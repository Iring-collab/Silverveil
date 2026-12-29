// 内联工具调用标记流式扣留门控、解析恢复与历史污染清洗（DSML / <tool_call> / tool_calls_begin）
//
// 解决问题：
//   1. DeepSeek V4 / V4.1 Flash 经中转网关（如 WorkBuddy）偶发吐出变体标记：
//        <｜DSML｜ calls> / <｜DSML｜function_calls> / <|DSML|function_calls>
//        <｜DSML｜ invoke name="run_shell">
//        <｜DSML｜ parameter name="command" string="true">...</｜DSML｜ parameter>
//      或 GLM/Qwen/网关拼接抖动吐出：
//        <tool_call>run_shell<arg_key>command</arg_key><arg_value>...</arg_value></tool_call>
//        <t<tool_call>ool_call>run_shell<arg_key>...</arg_key>...</tool_call>
//        <tool_call>{"name":"run_shell","arguments":{...}}</tool_call>
//      上游未将其转为结构化 delta.tool_calls，而是直接塞进 delta.content 且返回 toolCalls=[]。
//   2. 流式阶段（createInlineToolStreamGate）：
//      遇到疑似内联工具标记前缀时短暂存（<=28 字符），确认命中标记头后立即静默截留，不向前端吐出半个乱码标签；
//      普通 `<`（比较号、HTML、Markdown 代码块 ``` 内的示例）零延迟原样放行。
//   3. 收尾阶段（recoverInlineToolCalls）：
//      仅在当前调用确实提供了 tools 且名称命中白名单（或无白名单约束的显式 DSML 块）时恢复为结构化 toolCalls，
//      同时从可见正文中剥离标记块，让 Agent loop 无缝继续执行工具而非卡死停轮。
//   4. 历史防传染（stripHistoricalInlineToolMarkup）：
//      对历史已落盘的旧污染帧在组装请求消息时就地剥离裸 DSML 块，切断 few-shot 继续诱导模型裸吐 DSML。

function genRecoveredCallId() {
  return 'call_dsml_' + Math.random().toString(36).slice(2, 12);
}

/**
 * 提取本次请求允许的工具名集合与参数类型表。
 * @param {Array} tools
 * @returns {{ names: Set<string>, paramTypes: Map<string, Map<string, string>> }}
 */
export function buildAllowedToolMeta(tools) {
  const names = new Set();
  const paramTypes = new Map();
  if (!Array.isArray(tools)) return { names, paramTypes };
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    names.add(name);
    const schema = fn.parameters || fn.input_schema || null;
    const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
      ? schema.properties
      : null;
    if (props) {
      const pMap = new Map();
      for (const [k, v] of Object.entries(props)) {
        if (v && typeof v.type === 'string') pMap.set(k, v.type.toLowerCase());
      }
      paramTypes.set(name, pMap);
    }
  }
  return { names, paramTypes };
}

/**
 * 计算文本中所有三反引号 / 三波浪号 Markdown 围栏代码块的区间，避免误吞正文里的代码示例。
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
function findFencedCodeRanges(text) {
  const ranges = [];
  const fenceRe = /(^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)|$)/g;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    const leadLen = m[1] ? m[1].length : 0;
    ranges.push([m.index + leadLen, m.index + m[0].length]);
  }
  return ranges;
}

function isInsideRanges(pos, ranges) {
  for (const [s, e] of ranges) {
    if (pos >= s && pos < e) return true;
  }
  return false;
}

function coerceTypedValue(rawVal, stringAttr, expectedSchemaType) {
  if (stringAttr === 'true') return rawVal;
  if (expectedSchemaType === 'string' && stringAttr !== 'false') return rawVal;

  const trimmed = rawVal.trim();
  if (stringAttr === 'false') {
    if (!trimmed) return '';
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  // 无显式 string 属性时：仅在 schema 明确要求非 string，或值是典型 JSON 对象/数组/布尔/数字且与 schema 不冲突时解析
  if (expectedSchemaType && expectedSchemaType !== 'string') {
    try {
      return JSON.parse(trimmed);
    } catch {
      if (expectedSchemaType === 'number' || expectedSchemaType === 'integer') {
        const n = Number(trimmed);
        if (Number.isFinite(n)) return n;
      }
      if (expectedSchemaType === 'boolean') {
        if (trimmed === 'true') return true;
        if (trimmed === 'false') return false;
      }
      return rawVal;
    }
  }

  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'))
    || trimmed === 'true'
    || trimmed === 'false'
    || (/^-?\d+(?:\.\d+)?$/.test(trimmed) && trimmed.length <= 16)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return rawVal;
    }
  }
  return rawVal;
}

function parseDsmlInvokes(blockBody, toolMeta) {
  const calls = [];
  const invokeRe = /<[｜|]DSML[｜|]\s*invoke\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*invoke\s*>/gi;
  let im;
  while ((im = invokeRe.exec(blockBody)) !== null) {
    const name = String(im[1] || '').trim();
    if (!name) continue;
    if (toolMeta.names.size > 0 && !toolMeta.names.has(name)) continue;

    const pTypes = toolMeta.paramTypes.get(name) || null;
    const args = {};
    const paramBody = im[2] || '';
    const paramRe = /<[｜|]DSML[｜|]\s*parameter\s+name\s*=\s*"([^"]+)"(?:\s+string\s*=\s*"(true|false)")?\s*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*parameter\s*>/gi;
    let pm;
    let matchedParam = false;
    while ((pm = paramRe.exec(paramBody)) !== null) {
      matchedParam = true;
      const pName = String(pm[1] || '').trim();
      const strFlag = pm[2] ? pm[2].toLowerCase() : undefined;
      const rawVal = pm[3] ?? '';
      if (!pName) continue;
      const expectedType = pTypes ? pTypes.get(pName) : undefined;
      args[pName] = coerceTypedValue(rawVal, strFlag, expectedType);
    }
    if (!matchedParam && paramBody.trim().startsWith('{')) {
      try {
        const parsedObj = JSON.parse(paramBody.trim());
        if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
          Object.assign(args, parsedObj);
        }
      } catch { /* ignore */ }
    }
    calls.push({ id: genRecoveredCallId(), name, args });
  }
  return calls;
}

function parseXmlOrJsonToolCallBody(rawBody, toolMeta) {
  let body = String(rawBody || '');
  // 修复上游网关偶发切片拼接抖动：`<t<tool_call>ool_call>run_shell...` -> 剥掉开头的残片 `ool_call>`
  body = body.replace(/^[a-z_]{1,10}>/i, (m) => ('tool_call>'.endsWith(m.toLowerCase()) ? '' : m));
  const trimmed = body.trim();
  if (!trimmed) return null;

  // 形态 A: JSON 对象 <tool_call>{"name":"...", "arguments":{...}}</tool_call>
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      const fn = obj && obj.function && typeof obj.function === 'object' ? obj.function : obj;
      const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
      if (!name) return null;
      if (toolMeta.names.size > 0 && !toolMeta.names.has(name)) return null;
      let args = fn.arguments ?? fn.args ?? fn.parameters ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = { __raw: args }; }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
      return { id: genRecoveredCallId(), name, args };
    } catch {
      return null;
    }
  }

  // 形态 B: GLM XML 键值对 <tool_call>run_shell<arg_key>command</arg_key><arg_value>...</arg_value></tool_call>
  const headMatch = /^([A-Za-z0-9_.-]+)\s*([\s\S]*)$/.exec(trimmed);
  if (!headMatch) return null;
  const name = headMatch[1].trim();
  const rest = headMatch[2] || '';
  if (toolMeta.names.size > 0 && !toolMeta.names.has(name)) return null;
  if (rest && !/<arg_key>/i.test(rest)) return null;

  const pTypes = toolMeta.paramTypes.get(name) || null;
  const args = {};
  const argRe = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;
  let am;
  while ((am = argRe.exec(rest)) !== null) {
    const k = String(am[1] || '').trim();
    const v = am[2] ?? '';
    if (!k) continue;
    const expectedType = pTypes ? pTypes.get(k) : undefined;
    args[k] = coerceTypedValue(v, undefined, expectedType);
  }
  return { id: genRecoveredCallId(), name, args };
}

/**
 * 从模型输出文本中检测、解析并剥离裸露的内联工具调用标记（DSML / <tool_call> / tool_calls_begin）。
 *
 * @param {string} text
 * @param {Array} tools
 * @returns {{ matched: boolean, toolCalls: Array<{id:string,name:string,args:object}>, cleanText: string, format: string|null }}
 */
export function extractInlineToolCalls(text, tools = []) {
  const src = typeof text === 'string' ? text : '';
  if (!src || (!src.includes('DSML') && !src.includes('tool_call') && !src.includes('tool▁calls'))) {
    return { matched: false, toolCalls: [], cleanText: src, format: null };
  }

  const toolMeta = buildAllowedToolMeta(tools);
  const fencedRanges = findFencedCodeRanges(src);
  const removals = [];
  const recoveredCalls = [];
  let detectedFormat = null;

  // 1. 完整 <｜DSML｜ calls> ... </｜DSML｜ calls> 或 <｜DSML｜function_calls> ... </｜DSML｜function_calls>
  const dsmlBlockRe = /<[｜|]DSML[｜|]\s*(?:[a-z_]*_)?calls\s*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*(?:[a-z_]*_)?calls\s*>/gi;
  let m;
  while ((m = dsmlBlockRe.exec(src)) !== null) {
    if (isInsideRanges(m.index, fencedRanges)) continue;
    const calls = parseDsmlInvokes(m[1] || '', toolMeta);
    if (calls.length > 0 || toolMeta.names.size === 0) {
      recoveredCalls.push(...calls);
      removals.push([m.index, m.index + m[0].length]);
      detectedFormat = detectedFormat || 'dsml';
    }
  }

  // 1b. 无外层 calls 包裹的裸 <｜DSML｜ invoke ...>...</｜DSML｜ invoke>
  if (!removals.length && /<[｜|]DSML[｜|]\s*invoke\b/i.test(src)) {
    const bareInvokeRe = /<[｜|]DSML[｜|]\s*invoke\s+name\s*=\s*"([^"]+)"\s*>[\s\S]*?<\/[｜|]DSML[｜|]\s*invoke\s*>/gi;
    while ((m = bareInvokeRe.exec(src)) !== null) {
      if (isInsideRanges(m.index, fencedRanges)) continue;
      const calls = parseDsmlInvokes(m[0], toolMeta);
      if (calls.length > 0) {
        recoveredCalls.push(...calls);
        removals.push([m.index, m.index + m[0].length]);
        detectedFormat = detectedFormat || 'dsml_bare';
      }
    }
  }

  // 2. <tool_call>...</tool_call>（含上游抖动前缀 <t<tool_call>ool_call>...）
  const xmlToolRe = /(?:<[a-z_]{1,9}(?=<tool_call>))?<tool_call>([\s\S]*?)<\/tool_call>/gi;
  while ((m = xmlToolRe.exec(src)) !== null) {
    if (isInsideRanges(m.index, fencedRanges)) continue;
    if (isInsideRanges(m.index, removals)) continue;
    const parsed = parseXmlOrJsonToolCallBody(m[1] || '', toolMeta);
    if (parsed) {
      recoveredCalls.push(parsed);
      removals.push([m.index, m.index + m[0].length]);
      detectedFormat = detectedFormat || 'xml_tool_call';
    }
  }

  // 3. DeepSeek <｜tool▁calls▁begin｜> ... <｜tool▁calls▁end｜>
  const dsNativeRe = /<[｜|]tool[_▁]calls[_▁]begin[｜|]>([\s\S]*?)<[｜|]tool[_▁]calls[_▁]end[｜|]>/gi;
  while ((m = dsNativeRe.exec(src)) !== null) {
    if (isInsideRanges(m.index, fencedRanges)) continue;
    if (isInsideRanges(m.index, removals)) continue;
    const inner = m[1] || '';
    const itemRe = /<[｜|]tool[_▁]call[_▁]begin[｜|]>\s*(?:function\s*<[｜|]tool[_▁]sep[｜|]>\s*)?([A-Za-z0-9_.-]+)\s*(?:```json\s*)?([\s\S]*?)(?:```\s*)?<[｜|]tool[_▁]call[_▁]end[｜|]>/gi;
    let im;
    const localCalls = [];
    while ((im = itemRe.exec(inner)) !== null) {
      const name = String(im[1] || '').trim();
      if (!name || (toolMeta.names.size > 0 && !toolMeta.names.has(name))) continue;
      let args = {};
      const rawJson = String(im[2] || '').trim();
      if (rawJson) {
        try { args = JSON.parse(rawJson); } catch { args = { __raw: rawJson }; }
      }
      localCalls.push({ id: genRecoveredCallId(), name, args });
    }
    if (localCalls.length > 0) {
      recoveredCalls.push(...localCalls);
      removals.push([m.index, m.index + m[0].length]);
      detectedFormat = detectedFormat || 'deepseek_tool_calls_begin';
    }
  }

  if (!removals.length) {
    // 兜底：若模型因 max_tokens 被截断在半截 <｜DSML｜ 块里，虽无法安全执行残缺命令，也绝不把裸 DSML 乱码留在可见正文
    const truncatedDsmlIdx = src.search(/<[｜|]DSML[｜|]\s*(?:[a-z_]*_)?(?:calls|invoke)\b/i);
    if (truncatedDsmlIdx >= 0 && !isInsideRanges(truncatedDsmlIdx, fencedRanges)) {
      const cleanText = src.slice(0, truncatedDsmlIdx).replace(/[ \t]+\r?\n?$/, '').trimEnd();
      return { matched: true, toolCalls: [], cleanText, format: 'dsml_truncated' };
    }
    return { matched: false, toolCalls: [], cleanText: src, format: null };
  }

  removals.sort((a, b) => a[0] - b[0]);
  let out = '';
  let cursor = 0;
  for (const [s, e] of removals) {
    if (s > cursor) out += src.slice(cursor, s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < src.length) out += src.slice(cursor);
  const cleanText = out.replace(/\n{3,}/g, '\n\n').trim();

  return {
    matched: true,
    toolCalls: recoveredCalls,
    cleanText,
    format: detectedFormat,
  };
}

/**
 * 清洗历史消息中的裸 DSML / <tool_call> 残留文本（防已落盘污染帧在后续轮次继续 few-shot 诱导模型）。
 * 不修改含代码块包裹的正常技术讨论文本。
 * @param {string} text
 * @returns {string}
 */
export function stripHistoricalInlineToolMarkup(text) {
  if (typeof text !== 'string' || !text) return text;
  if (!text.includes('DSML') && !text.includes('<tool_call>') && !text.includes('tool▁calls▁begin')) {
    return text;
  }
  const res = extractInlineToolCalls(text, []);
  if (!res.matched) {
    // 历史清洗时允许无 tools 白名单剥离显式 <t<tool_call>ool_call>...<arg_key>...</tool_call>
    if (/<tool_call>[\s\S]*?<arg_key>[\s\S]*?<\/tool_call>/i.test(text)) {
      const fenced = findFencedCodeRanges(text);
      const xmlRe = /(?:<[a-z_]{1,9}(?=<tool_call>))?<tool_call>[\s\S]*?<arg_key>[\s\S]*?<\/tool_call>/gi;
      let m;
      const rems = [];
      while ((m = xmlRe.exec(text)) !== null) {
        if (!isInsideRanges(m.index, fenced)) rems.push([m.index, m.index + m[0].length]);
      }
      if (rems.length) {
        let out = '';
        let cur = 0;
        for (const [s, e] of rems) {
          if (s > cur) out += text.slice(cur, s);
          cur = Math.max(cur, e);
        }
        if (cur < text.length) out += text.slice(cur);
        return out.trim();
      }
    }
    return text;
  }
  return res.cleanText;
}

// 流式监控的精确内联工具起始标记（统一小写比对）
const INLINE_TOOL_OPEN_MARKERS = [
  '<｜dsml｜',
  '<|dsml|',
  '<tool_call>',
  '<｜tool▁calls▁begin｜>',
  '<|tool_calls_begin|>',
];

function classifyLeadingAngleCandidate(candidate) {
  const lower = candidate.toLowerCase();
  for (const marker of INLINE_TOOL_OPEN_MARKERS) {
    if (lower.startsWith(marker)) return 'confirmed';
    if (marker.startsWith(lower)) return 'prefix';
  }
  // 兼容上游网关拼接抖动：<t<tool_call> / <to<tool_call> ...
  const stutterMatch = /^<[a-z_]{1,9}(<.*)$/s.exec(lower);
  if (stutterMatch) {
    const second = stutterMatch[1];
    if (second.startsWith('<tool_call>')) return 'confirmed';
    if ('<tool_call>'.startsWith(second)) return 'prefix';
  }
  return 'none';
}

function updateFenceState(emittedChunk, inFenceState) {
  // 轻量追踪三反引号状态，确保 Markdown 代码块内的 `<｜DSML｜` 示例不会被流式门控吞掉
  let count = 0;
  const re = /`{3,}/g;
  while (re.exec(emittedChunk) !== null) count += 1;
  return (count % 2 === 1) ? !inFenceState : inFenceState;
}

/**
 * 包装 LlmClient 的流式 onDelta：
 *   - 正常文字（不含工具标记头）零延迟透传；
 *   - 遇到 `<` 时若可能是 `<｜DSML｜` / `<tool_call>` 等前缀，最多暂存 <=24 字符等待下一块确认；
 *   - 一旦确认命中内联工具调用标记头，立即扣留后续文本不再向前端流式吐出乱码代码；
 *   - 请求结束调用 finalize(recovered) 决定丢弃标记块还是补放非工具普通文本。
 */
export function createInlineToolStreamGate(rawOnDelta, { enabled = true } = {}) {
  if (!enabled || typeof rawOnDelta !== 'function') {
    return {
      onDelta: rawOnDelta,
      wasSuppressed: () => false,
      finalize: () => {},
    };
  }

  let pending = '';
  let suppressed = '';
  let isCapturing = false;
  let inCodeFence = false;

  const emitText = (s) => {
    if (!s) return;
    inCodeFence = updateFenceState(s, inCodeFence);
    rawOnDelta({ type: 'text', delta: s });
  };

  const processBuffer = () => {
    while (pending.length > 0) {
      if (isCapturing) {
        suppressed += pending;
        pending = '';
        return;
      }
      if (inCodeFence) {
        const fenceCloseIdx = pending.indexOf('```');
        if (fenceCloseIdx < 0) {
          const out = pending;
          pending = '';
          emitText(out);
          return;
        }
        const sliceEnd = fenceCloseIdx + 3;
        const out = pending.slice(0, sliceEnd);
        pending = pending.slice(sliceEnd);
        emitText(out);
        continue;
      }

      const ltIdx = pending.indexOf('<');
      if (ltIdx < 0) {
        const out = pending;
        pending = '';
        emitText(out);
        return;
      }
      if (ltIdx > 0) {
        const lead = pending.slice(0, ltIdx);
        pending = pending.slice(ltIdx);
        emitText(lead);
        if (inCodeFence) continue;
      }

      // 此时 pending[0] === '<'
      const status = classifyLeadingAngleCandidate(pending);
      if (status === 'confirmed') {
        isCapturing = true;
        suppressed += pending;
        pending = '';
        return;
      }
      if (status === 'prefix') {
        // 还不够长度判定，留在 pending 等下一个 SSE chunk（最多 ~22 字符）
        return;
      }
      // 确定不是工具标记头：放出 '<'，继续扫描剩余部分（防 `<3 <｜DSML｜` 紧邻情况）
      const oneChar = pending[0];
      pending = pending.slice(1);
      emitText(oneChar);
    }
  };

  const wrappedOnDelta = (chunk) => {
    if (!chunk || chunk.type !== 'text') {
      return rawOnDelta(chunk);
    }
    const delta = String(chunk.delta ?? '');
    if (!delta) return;
    pending += delta;
    processBuffer();
  };

  return {
    onDelta: wrappedOnDelta,
    wasSuppressed: () => isCapturing,
    finalize({ recovered = null, tools = [] } = {}) {
      if (isCapturing) {
        const fullHeld = suppressed + pending;
        suppressed = '';
        pending = '';
        if (recovered && recovered.matched) {
          const tailRes = extractInlineToolCalls(fullHeld, tools);
          if (tailRes.matched && tailRes.cleanText) {
            emitText(tailRes.cleanText);
          }
          return;
        }
        // 命中 `<tool_call>` 但名字不在白名单且不是 DSML 内部控制符时，补发原文本避免吞字
        if (fullHeld && !/<[｜|]DSML[｜|]/i.test(fullHeld)) {
          rawOnDelta({ type: 'text', delta: fullHeld });
        }
        return;
      }
      if (pending) {
        const rest = pending;
        pending = '';
        emitText(rest);
      }
    },
  };
}
