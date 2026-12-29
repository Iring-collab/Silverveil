import { applyToolReplay } from './tool-replay.mjs';
// LLM 客户端 —— 多协议 / 多供应商：OpenAI Chat Completions、Anthropic Messages 与 Google Gemini
//
// ★ 支持三种协议：
//     protocol=openai      POST <base>/chat/completions
//     protocol=anthropic   POST <base>/v1/messages           （x-api-key + anthropic-version）
//     protocol=gemini      POST <base>/models/<model>:streamGenerateContent?alt=sse
//
// ★ 同时支持：
//   · tools 完整映射（tool_calls / tool_use / functionCall）与多模态图片块；
//   · 多供应商档案（config.llm.providers）+ 单次调用动态覆盖 provider / model；
//   · 未知协议直接报错，不做「猜一个继续跑」的降级。

import {
  DEFAULT_BASE as PRESET_DEFAULT_BASE,
  PROVIDER_PRESETS,
  resolveProviderPreset,
  resolveStaticModelInfo,
  normalizeReasoningEffort,
  resolveSupportedReasoningEfforts,
  clampReasoningEffort,
} from './providers.mjs';
import { canonicalizeTools } from './tool-canonical.mjs';
import {
  attachRuntimeTail,
  cutRuntimeTail,
  resolveRuntimeTail,
  markRuntimeTail,
  readRuntimeTailMeta,
} from '../agent/runtime-tail.mjs';
import { tapLlmRequest } from '../powertools/telemetry.mjs';
import crypto from 'node:crypto';
import { getProtocolAdapter, hasProtocolAdapter } from './protocol-registry.mjs';
import {
  extractInlineToolCalls,
  stripHistoricalInlineToolMarkup,
  createInlineToolStreamGate,
} from './inline-tool-markup.mjs';

// Count calls to fetch, not redirects or network packets. Private to this chat() call.
function requestFetch(acc, ...args) {
  if (acc) acc.sends++;
  return (acc?.fetchImpl || globalThis.fetch)(...args);
}

function requestFlow(acc, retry, result, inline) {
  const counts = { retry, sends: acc.sends, protocol: acc.protocolCode };
  if (!result) return counts;
  try {
    // Never retain a raw finish reason. 0 other, null unavailable.
    const reason = result.finishReason;
    const finish = reason == null ? null
      : ['stop', 'STOP', 'stop_sequence', 'end_turn', 'completed'].includes(reason) ? 1
      : ['tool_calls', 'function_call', 'tool_use'].includes(reason) ? 2
      : ['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens'].includes(reason) ? 3
      : ['content_filter', 'refusal', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT'].includes(reason) ? 4
      : reason === 'pause_turn' ? 5
      : ['error', 'failed', 'incomplete', 'MALFORMED_FUNCTION_CALL'].includes(reason) ? 6 : 0;
    const tools = Array.isArray(result.toolCalls) ? result.toolCalls.length : null;
    // Final output presence uses the same bits as deltas, including non-stream results.
    const output = (typeof result.text === 'string' && result.text.length ? 1 : 0)
      | (typeof result.reasoning === 'string' && result.reasoning.length ? 2 : 0);
    return { ...counts, output, tools, inline: inline ? tools : 0, finish };
  } catch { return counts; }
}

function computeWirePrefixHash(protocol, wireBody) {
  // Boundaries come from the encoder's non-enumerable metadata, never from
  // untrusted user text. Preserve the static part of a merged last message.
  try {
    if (!wireBody || typeof wireBody !== 'object') return null;
    const meta = readRuntimeTailMeta(wireBody);
    const prefix = { protocol, model: wireBody.model || null, tools: wireBody.tools || null };
    const messagesKey = protocol === 'gemini' ? 'contents' : 'messages';
    const contentKey = protocol === 'gemini' ? 'parts' : 'content';
    if (protocol === 'anthropic') prefix.system = wireBody.system || null;
    if (protocol === 'gemini') prefix.systemInstruction = wireBody.systemInstruction || null;
    const all = wireBody[messagesKey];
    if (!Array.isArray(all)) return null;
    if (!meta) prefix[messagesKey] = all;
    else {
      const i = meta.wireIndex;
      if (!Number.isSafeInteger(i) || i < 0 || i !== all.length - 1) return null;
      const body = all.slice(0, i);
      const tail = all[i];
      const content = tail?.[contentKey];
      if (meta.mode === 'message') {
        // Nothing in the last message belongs to the prefix.
      } else if (Number.isSafeInteger(meta.prefixChars)) {
        const text = Array.isArray(content) ? content[0]?.text : content;
        if (typeof text !== 'string' || meta.prefixChars < 0 || meta.prefixChars > text.length) return null;
        body.push({ ...tail, [contentKey]: text.slice(0, meta.prefixChars) });
      } else if (['merged-block', 'merged-part', 'merged-tool-part'].includes(meta.mode)) {
        const at = meta.prefixBlocks ?? meta.partIndex ?? meta.blockIndex;
        if (!Array.isArray(content) || !Number.isSafeInteger(at) || at < 0 || at >= content.length) return null;
        if (at > 0) body.push({ ...tail, [contentKey]: content.slice(0, at) });
      } else return null;
      prefix[messagesKey] = body;
    }
    return crypto.createHash('sha256').update(JSON.stringify(prefix), 'utf8').digest('hex').slice(0, 16);
  } catch { return null; }
}

export const ANTHROPIC_THINKING_BUDGETS = Object.freeze({
  low: 2048,
  medium: 6144,
  high: 12288,
  max: 24576,
});

export const GEMINI_THINKING_BUDGETS = Object.freeze({
  off: 0,
  low: 1024,
  medium: 4096,
  high: 10240,
  max: 20480,
});

function isDeepSeekProfile(prof) {
  if (!prof) return false;
  const id = String(prof.id || prof.provider || '').toLowerCase();
  const model = String(prof.model || '').toLowerCase();
  const base = String(prof.baseUrl || '').toLowerCase();
  return id.includes('deepseek') || model.includes('deepseek') || base.includes('api.deepseek.com');
}

function isOfficialDeepSeekEndpoint(prof) {
  if (!prof || !prof.baseUrl) return false;
  try {
    const host = new URL(String(prof.baseUrl)).hostname.toLowerCase();
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
  } catch {
    return String(prof.baseUrl).toLowerCase().includes('api.deepseek.com');
  }
}

function isDeepSeekV4OrFlashModel(model) {
  return /deepseek[-_/]?v4|deepseek[-_/]?flash/i.test(String(model || ''));
}

function isNativeOpenAIProfile(prof) {
  if (!prof) return false;
  const id = String(prof.id || prof.provider || '').toLowerCase();
  const base = String(prof.baseUrl || '').toLowerCase();
  return id === 'openai' || base.includes('api.openai.com');
}

import { isKeylessProfile } from './key-policy.mjs';
export { isKeylessProfile };

/** 按协议决定默认 authStyle：Anthropic 默认 'x-api-key'（避免同时发双头导致严格网关 401）。 */
export function defaultAuthStyleFor(protocol) {
  const p = normalizeProtocol(protocol);
  if (p === 'anthropic') return 'x-api-key';
  const adapter = getProtocolAdapter(p);
  if (adapter && adapter.defaultAuthStyle) return adapter.defaultAuthStyle;
  return 'bearer';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 换气掐断信号（2026-11-13）。
 *
 * ★ `partial` 是掐断前已经累积的部分内容 —— 不丢，留给调用方决定要不要落盘。
 */
export class HuanqiBreak extends Error {
  constructor(info) {
    const i = info || {};
    super('银线掐断：' + (i.reason || '推理在收敛') + '（' + (i.chars || 0) + ' 字符）');
    this.name = 'HuanqiBreak';
    this.__huanqiBreak = true;
    this.detail = i;
  }
}

export const DEFAULT_BASE = {
  openai: PRESET_DEFAULT_BASE.openai,
  anthropic: PRESET_DEFAULT_BASE.anthropic,
  gemini: PRESET_DEFAULT_BASE.gemini,
};

/** Anthropic Messages API 要求这个版本头，且是必填。 */
export const ANTHROPIC_VERSION = '2023-06-01';

const REDACT_RULES = [
  [/bearer\s+[A-Za-z0-9._\-]{6,}/gi, 'Bearer ***'],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9._\-]{6,}/g, 'key-***'],
  [/\bAIza[0-9A-Za-z\-_]{12,}/g, 'key-***'],
  [/\b(api[_-]?key|token|secret|password|passwd|key)\s*[=:]\s*[^\s,;'"}]+/gi, '$1=***'],
  [/https?:\/\/[^/\s@]+@/g, 'http://***@'],
];
export function safeErrorText(e) {
  let s = String((e && e.message) || e || '未知错误');
  for (const [re, rep] of REDACT_RULES) s = s.replace(re, rep);
  return s.slice(0, 300);
}

/**
 * 服务商报错正文 → 写进错误消息的摘录（≤500 字）。
 * ★ 有的网关报错时会把请求原样回显：包尾（运行时附注）跟着进了错误消息，就会随 FRAME.ERROR 落盘、进统计。
 *   这里把回显出来的包尾折叠掉（含 JSON 的 < 转义与 HTML 转义写法）。这不是切包尾 ——
 *   请求进上下文仍只按 tailStart 一次切片；这里处理的是服务商回给我们的一段不可信文字。
 */
const TAIL_ECHO_RE = /(?:<|\\u003c|&lt;)runtime_tail(?:>|\\u003e|&gt;)[\s\S]*?(?:(?:<|\\u003c|&lt;)\/runtime_tail(?:>|\\u003e|&gt;)|$)/gi;
function providerErrorExcerpt(t) {
  return String(t == null ? '' : t).replace(TAIL_ECHO_RE, '〔回显的包尾已省略〕').slice(0, 500);
}

/** 发出前就注定失败、重试也不会变好的配置错误（与 Powertools 的 preflight 口径一致）。 */
const PREFLIGHT_CONFIG_ERROR_RE = /^(?:LLM 未配置|未知协议)/;

/** 可被 signal 提前叫醒的退避等待：中止后不再干等完整个退避间隔。 */
function sleepUnlessAborted(ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * 协议名归一化。不认识的写法抛错（不静默退回 openai）。
 */
export function normalizeProtocol(p) {
  const s = String(p == null ? '' : p).trim().toLowerCase();
  if (!s) return 'openai';
  if (s === 'openai' || s === 'openai-chat' || s === 'chat-completions' || s === 'openai-completions') return 'openai';
  if (s === 'anthropic' || s === 'anthropic-messages' || s === 'messages' || s === 'claude') return 'anthropic';
  if (s === 'gemini' || s === 'google' || s === 'google-gemini' || s === 'generative-language') return 'gemini';
  if (hasProtocolAdapter(s)) return s;
  throw new Error('未知协议：' + p + '（只支持 openai / anthropic / gemini）');
}

/**
 * 地址规范化：去尾斜杠、去掉「用户把端点整条粘进来」造成的重复；留空按预设或协议取默认地址。
 */
export function normalizeBaseUrl(baseUrl, protocol, providerId) {
  const p = normalizeProtocol(protocol);
  const adapter = (p !== 'openai' && p !== 'anthropic' && p !== 'gemini') ? getProtocolAdapter(p) : null;
  let s = String(baseUrl == null ? '' : baseUrl).trim();
  if (!s) {
    const preset = providerId ? resolveProviderPreset(providerId) : null;
    if (preset && normalizeProtocol(preset.protocol) === p && preset.baseUrl) return preset.baseUrl;
    if (adapter) return adapter.defaultBaseUrl || '';
    return DEFAULT_BASE[p];
  }
  if (adapter && typeof adapter.normalizeBaseUrl === 'function') {
    return adapter.normalizeBaseUrl(s);
  }
  s = s.replace(/\/+$/, '');
  if (p === 'anthropic') {
    s = s.replace(/\/v1\/messages$/i, '');
    s = s.replace(/\/messages$/i, '');
    s = s.replace(/\/v1$/i, '');
  } else if (p === 'gemini') {
    s = s.replace(/\/models\/[^/]+:(?:stream)?generateContent$/i, '');
    s = s.replace(/\/models$/i, '');
  } else if (p === 'openai') {
    s = s.replace(/\/chat\/completions$/i, '');
    s = s.replace(/\/v1\/chat\/completions$/i, '/v1');
  }
  return s.replace(/\/+$/, '');
}

function splitDataUrl(url) {
  const m = String(url || '').match(/^data:([^;]+);base64,(.+)$/i);
  return m ? { mediaType: m[1], data: m[2] } : null;
}

function normalizeImageBlock(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.type === 'image') {
    const data = String(b.data || b.base64 || '').trim();
    if (!data) return null;
    return { mediaType: String(b.mediaType || b.mimeType || 'image/png'), data };
  }
  if (b.type === 'image_url') {
    const u = typeof b.image_url === 'string' ? b.image_url : (b.image_url && b.image_url.url) || '';
    const d = splitDataUrl(u);
    if (d) return d;
    if (u) return { url: u };
  }
  return null;
}

/**
 * 把工具调用参数安全归一化为纯 JSON 对象（兼容 DSH 迁移帧二次 JSON 编码、空串或非对象值），
 * 避免 OpenAI/DeepSeek/WorkBuddy 报 11133 model_param_invalid、Anthropic 报 tool_use.input 非对象、
 * Gemini 报 functionCall.args 非 Struct。
 */
export function parseToolCallArgsObject(raw) {
  let v = raw;
  for (let depth = 0; depth < 3; depth++) {
    if (v == null || v === '') return {};
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s) return {};
      try {
        v = JSON.parse(s);
        continue;
      } catch {
        return { __raw: s };
      }
    }
    if (typeof v === 'object' && !Array.isArray(v)) {
      return v;
    }
    return { value: v };
  }
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : { __raw: String(raw == null ? '' : raw) };
}

/**
 * 把通用内容块归一化为 OpenAI chat.completions 消息数组（兼容 string 与多模态块），
 * 同时强校验 OpenAI/DeepSeek/WorkBuddy 对话拓扑不变量：
 *   1. 每个 assistant.tool_calls 必须紧跟对应的 role:'tool' 结果；未配对的孤立 tool_call 降级为文本或移除（避免 HTTP 400 / 11133）；
 *   2. 孤立的 role:'tool'（前面没有对应 tool_call_id）剔除；
 *   3. tool_calls[i].function.arguments 保证解码为合法 JSON 对象（解开二次 JSON 字符串编码）；
 *   4. 剔除空 assistant 帧，合并连续同角色消息（user→user / assistant→assistant），并确保首条非 system 消息为 user。
 */
export function toOpenAIMessages(messages) {
  const normalized = [];
  for (const m of (messages || [])) {
    if (!m) continue;
    const isAssistant = m.role === 'assistant';
    if (!Array.isArray(m.content)) {
      const nextContent = (isAssistant && typeof m.content === 'string')
        ? stripHistoricalInlineToolMarkup(m.content)
        : m.content;
      normalized.push({ ...m, content: nextContent });
      continue;
    }
    const parts = [];
    for (const b of m.content) {
      if (!b) continue;
      if (b.type === 'text') {
        if (b.text != null) {
          const cleanPartText = isAssistant ? stripHistoricalInlineToolMarkup(String(b.text)) : String(b.text);
          if (cleanPartText || !isAssistant) parts.push({ type: 'text', text: cleanPartText });
        }
      } else if (b.type === 'image' || b.type === 'image_url') {
        const img = normalizeImageBlock(b);
        if (!img) continue;
        const url = img.url || ('data:' + img.mediaType + ';base64,' + img.data);
        parts.push({ type: 'image_url', image_url: { url } });
      }
    }
    normalized.push({
      ...m,
      content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
    });
  }

  // Pass 1: pair assistant.tool_calls strictly with immediately following role:'tool' responses
  const paired = [];
  for (let i = 0; i < normalized.length; i++) {
    const m = normalized[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      // Collect contiguous role:'tool' messages directly following this assistant message
      const followingTools = [];
      let j = i + 1;
      while (j < normalized.length && normalized[j] && normalized[j].role === 'tool') {
        followingTools.push(normalized[j]);
        j++;
      }
      const answeredIds = new Set(
        followingTools.map((t) => String(t.tool_call_id || '').trim()).filter(Boolean)
      );
      const validCalls = [];
      const droppedNames = [];
      for (const tc of m.tool_calls) {
        const cid = String((tc && tc.id) || '').trim();
        if (cid && answeredIds.has(cid)) {
          const fn = (tc && tc.function) || {};
          const argObj = parseToolCallArgsObject(fn.arguments);
          validCalls.push({
            ...tc,
            type: tc.type || 'function',
            function: {
              ...fn,
              name: String(fn.name || 'tool'),
              arguments: JSON.stringify(argObj),
            },
          });
        } else {
          const fnName = String((tc && tc.function && tc.function.name) || 'tool').trim();
          droppedNames.push(fnName);
        }
      }
      const validCallIds = new Set(validCalls.map((tc) => String(tc.id || '').trim()));
      const validTools = followingTools.filter((t) => validCallIds.has(String(t.tool_call_id || '').trim()));

      if (validCalls.length > 0) {
        paired.push({ ...m, tool_calls: validCalls });
        for (const t of validTools) paired.push(t);
      } else {
        // All tool_calls were orphaned (e.g. interrupted/migrated turn): downgrade cleanly to text-only assistant msg
        const cleanCopy = { ...m };
        delete cleanCopy.tool_calls;
        const hasText = typeof cleanCopy.content === 'string'
          ? cleanCopy.content.trim().length > 0
          : (Array.isArray(cleanCopy.content) && cleanCopy.content.length > 0);
        if (hasText) {
          paired.push(cleanCopy);
        } else if (droppedNames.length) {
          paired.push({ role: 'assistant', content: `[中断的工具调用：${droppedNames.join('、')}]` });
        }
      }
      i = j - 1;
      continue;
    }

    if (m.role === 'tool') {
      // Orphaned tool result without preceding assistant.tool_calls -> skip to keep schema valid
      continue;
    }

    paired.push(m);
  }

  // Pass 2: drop empty assistant messages, merge consecutive same-role (user->user, assistant->assistant),
  // and ensure the first non-system message is role:'user' (strict OpenAI/DeepSeek/WorkBuddy requirement).
  const out = [];
  const mergeContent = (a, b) => {
    const hasA = Array.isArray(a) ? a.length > 0 : String(a == null ? '' : a).length > 0;
    const hasB = Array.isArray(b) ? b.length > 0 : String(b == null ? '' : b).length > 0;
    if (!hasA) return b == null ? '' : b;
    if (!hasB) return a == null ? '' : a;
    if (typeof a === 'string' && typeof b === 'string') return a + '\n\n' + b;
    const toParts = (c) => (Array.isArray(c) ? c : [{ type: 'text', text: String(c) }]);
    return [...toParts(a), ...toParts(b)];
  };

  for (const m of paired) {
    if (m.role === 'assistant') {
      const hasCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      const hasText = Array.isArray(m.content) ? m.content.length > 0 : String(m.content == null ? '' : m.content).trim().length > 0;
      if (!hasCalls && !hasText) continue;
    }

    const prev = out.length ? out[out.length - 1] : null;
    if (m.role === 'user' && prev && prev.role === 'user') {
      out[out.length - 1] = { ...prev, content: mergeContent(prev.content, m.content) };
      continue;
    }
    if (m.role === 'assistant' && prev && prev.role === 'assistant' && !(Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0)) {
      const merged = {
        ...prev,
        content: mergeContent(prev.content, m.content),
      };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        merged.tool_calls = m.tool_calls;
      }
      out[out.length - 1] = merged;
      continue;
    }
    out.push(m);
  }

  // Ensure leading non-system message is 'user' (e.g. when a long session window starts mid-turn on an assistant frame)
  const firstNonSysIdx = out.findIndex((m) => m && m.role !== 'system');
  if (firstNonSysIdx >= 0 && out[firstNonSysIdx].role !== 'user') {
    out.splice(firstNonSysIdx, 0, { role: 'user', content: '（接续前文对话）' });
  }
  return out;
}

/**
 * 包尾（OpenAI / DeepSeek 形状）：把包尾接在已转换好的正文消息最后。
 * ★ 正文最后一条是 user 时并进这一条（字符串内容追加在原文之后、多模态内容追加一个 text 块），
 *   不产生连续两条 user（DeepSeek reasoner / 严格模板会拒）；其余情况（tool / assistant / system）
 *   追加一条独立 user —— 工具结果之后的包尾就落在工具结果后面。原消息对象一律不改，只换成新对象。
 * @returns {{ wireIndex:number, mode:'message'|'merged-text'|'merged-part', charOffset?:number, partIndex?:number }}
 */
function appendTailToOpenAIMessages(out, tailText, tailImages = null) {
  const imgParts = [];
  if (Array.isArray(tailImages)) {
    for (const rawImg of tailImages) {
      const img = normalizeImageBlock(rawImg);
      if (!img) continue;
      const url = img.url || ('data:' + img.mediaType + ';base64,' + img.data);
      imgParts.push({ type: 'image_url', image_url: { url } });
    }
  }
  const last = out.length ? out[out.length - 1] : null;
  if (last && last.role === 'user') {
    if (Array.isArray(last.content)) {
      out[out.length - 1] = { ...last, content: [...last.content, { type: 'text', text: tailText }, ...imgParts] };
      return { wireIndex: out.length - 1, mode: 'merged-part', partIndex: last.content.length };
    }
    const base = String(last.content == null ? '' : last.content);
    const sep = base ? '\n\n' : '';
    if (imgParts.length > 0) {
      out[out.length - 1] = { ...last, content: [{ type: 'text', text: base + sep + tailText }, ...imgParts] };
      return { wireIndex: out.length - 1, mode: 'merged-part', partIndex: 0, prefixChars: base.length };
    }
    out[out.length - 1] = { ...last, content: base + sep + tailText };
    return { wireIndex: out.length - 1, mode: 'merged-text', charOffset: base.length + sep.length, prefixChars: base.length };
  }
  if (imgParts.length > 0) {
    out.push({ role: 'user', content: [{ type: 'text', text: tailText }, ...imgParts] });
    return { wireIndex: out.length - 1, mode: 'message' };
  }
  out.push({ role: 'user', content: tailText });
  return { wireIndex: out.length - 1, mode: 'message' };
}

/**
 * 严格聊天模板的拒绝报文：少数本地模型（Mistral / Gemma 一类的 Jinja 模板、mistral-common 分词器）
 * 要求工具结果之后只能是 assistant，见到「tool → user」就报错，例如
 *   "After the optional system message, conversation roles must alternate user/assistant/..."
 *   "Unexpected role 'user' after role 'tool'"
 *   "Error rendering prompt with jinja template: ..."
 * ★ 只认这类明确的「角色顺序 / 模板渲染」报错；别的 4xx/5xx 照旧走原来的处理。
 */
const STRICT_TEMPLATE_REJECT_RE = /roles must alternate|must alternate (?:between )?(?:user|roles)|after the optional system message|unexpected (?:message )?role|after role ['"]?tool|(?:jinja|chat[ _-]?template)[^\n]{0,80}(?:error|exception|fail|raise)|error rendering prompt/i;
const STRICT_TEMPLATE_STATUSES = new Set([400, 422, 500]);

function strictTemplateKey(prof) {
  return String((prof && prof.baseUrl) || '') + '\n' + String((prof && prof.model) || '');
}

/**
 * 严格模板兜底：把「工具结果之后单独一条 user」的包尾并进最后一条工具结果的文本末尾（不再多出一条 user）。
 * ★ 只改线上报文：正文消息对象不动，元数据照旧记下包尾起点（mode = merged-tool / merged-tool-part）。
 *   不适用（没有包尾、包尾不是单独一条、前一条不是 tool）时返回 null。
 */
function mergeTailIntoToolResult(body) {
  const meta = readRuntimeTailMeta(body);
  if (!meta || meta.protocol !== 'openai' || meta.mode !== 'message') return null;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const ti = meta.wireIndex;
  const tool = msgs[ti - 1];
  const tailMsg = msgs[ti];
  if (ti !== msgs.length - 1 || !tool || tool.role !== 'tool' || !tailMsg || typeof tailMsg.content !== 'string') return null;
  let merged;
  let placement;
  if (Array.isArray(tool.content)) {
    merged = { ...tool, content: [...tool.content, { type: 'text', text: tailMsg.content }] };
    placement = { mode: 'merged-tool-part', partIndex: tool.content.length };
  } else {
    const base = String(tool.content == null ? '' : tool.content);
    const sep = base ? '\n\n' : '';
    merged = { ...tool, content: base + sep + tailMsg.content };
    placement = { mode: 'merged-tool', charOffset: base.length + sep.length, prefixChars: base.length };
  }
  const next = { ...body, messages: [...msgs.slice(0, ti - 1), merged] };
  markRuntimeTail(next, { ...meta, wireIndex: ti - 1, ...placement });
  return next;
}

/**
 * 包尾（Anthropic 形状）：包尾永远是最后一条消息的最后一个块；
 * 断点 3 打在它之前最后一个非 thinking 块上 —— 也就是正文末尾，绝不落在包尾里。
 */
function markAnthropicBodyEndBreakpoint(msgs, tailBlockCount = 1) {
  const skipTail = Math.max(1, Number(tailBlockCount) || 1);
  for (let mi = msgs.length - 1; mi >= 0; mi--) {
    const m = msgs[mi];
    if (!m || !Array.isArray(m.content)) continue;
    const start = mi === msgs.length - 1 ? m.content.length - 1 - skipTail : m.content.length - 1;
    for (let bi = start; bi >= 0; bi--) {
      const blk = m.content[bi];
      if (blk && typeof blk === 'object' && blk.type !== 'thinking' && blk.type !== 'redacted_thinking') {
        m.content[bi] = { ...blk, cache_control: { type: 'ephemeral' } };
        return { wireIndex: mi, blockIndex: bi };
      }
    }
  }
  return null;
}

function releaseSseReader(reader, consumed) {
  if (!consumed) {
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
  }
  try { reader.releaseLock(); } catch {}
}

function closeSseOnAbort(reader, signal) {
  let closed = false;
  const stop = () => finish(false);
  function finish(consumed) {
    if (closed) return;
    closed = true;
    try { signal?.removeEventListener('abort', stop); } catch {}
    releaseSseReader(reader, consumed);
  }
  if (signal?.aborted) stop();
  else if (signal) {
    try { signal.addEventListener('abort', stop, { once: true }); } catch {}
  }
  return finish;
}

/** 一次 SSE 读取：把 "event: x / data: {...}" 拆成 { event, data }。 */
async function* sseEvents(resp, signal) {
  const reader = resp.body.getReader();
  const finish = closeSseOnAbort(reader, signal);
  const dec = new TextDecoder();
  let buf = '';
  let ev = '';
  let consumed = false;
  try {
  while (true) {
    const { value, done } = await reader.read();
    if (done) { consumed = true; break; }
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') { ev = ''; continue; }
      if (line.startsWith('event:')) { ev = line.slice(6).trim(); continue; }
      if (line.startsWith('data:')) { yield { event: ev, data: line.slice(5).trim() }; continue; }
    }
  }
  } finally { finish(consumed); }
}

/**
 * OpenAI 形状的 messages → Anthropic 的 { system, messages }。
 * ① system 不是一条 message，是顶层字段；
 * ② 相邻同角色消息必须合并；支持 text + image base64 / url。
 */
export function toAnthropicMessages(messages) {
  const sysParts = [];
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) { last.content = last.content.concat(blocks); return; }
    out.push({ role, content: blocks });
  };

  for (let idx = 0; idx < (messages || []).length; idx++) {
    const m = messages[idx];
    if (!m) continue;
    if (m.role === 'system') {
      const s = Array.isArray(m.content)
        ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : String(m.content || '');
      if (s) sysParts.push(s);
      continue;
    }

    if (m.role === 'assistant') {
      const blocks = [];
      const t = typeof m.content === 'string' ? stripHistoricalInlineToolMarkup(m.content) : '';
      if (t) blocks.push({ type: 'text', text: t });
      const rawCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      if (rawCalls.length > 0) {
        const followingTools = [];
        let j = idx + 1;
        while (j < messages.length && messages[j] && messages[j].role === 'tool') {
          followingTools.push(messages[j]);
          j++;
        }
        const answeredIds = new Set(followingTools.map((tr) => String(tr.tool_call_id || '').trim()).filter(Boolean));
        const keptIds = new Set();
        for (const c of rawCalls) {
          const cid = String((c && c.id) || '').trim();
          if (!cid || !answeredIds.has(cid)) continue;
          keptIds.add(cid);
          const fn = (c && c.function) || {};
          const input = parseToolCallArgsObject(fn.arguments);
          blocks.push({
            type: 'tool_use',
            id: cid,
            name: fn.name || '',
            input,
          });
        }
        if (blocks.length) push('assistant', blocks);
        const resultBlocks = [];
        for (const tr of followingTools) {
          const cid = String(tr.tool_call_id || '').trim();
          if (!cid || !keptIds.has(cid)) continue;
          resultBlocks.push({
            type: 'tool_result',
            tool_use_id: cid,
            content: String(tr.content == null ? '' : tr.content),
          });
        }
        if (resultBlocks.length) push('user', resultBlocks);
        idx = j - 1;
        continue;
      }
      push('assistant', blocks);
      continue;
    }

    if (m.role === 'tool') {
      // Orphaned tool result without preceding assistant tool_use -> skip
      continue;
    }

    if (Array.isArray(m.content)) {
      const blocks = [];
      for (const b of m.content) {
        if (!b) continue;
        if (b.type === 'text' && b.text) blocks.push({ type: 'text', text: String(b.text) });
        else if (b.type === 'image' || b.type === 'image_url') {
          const img = normalizeImageBlock(b);
          if (!img) continue;
          if (img.data) {
            blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
          } else if (img.url) {
            blocks.push({ type: 'image', source: { type: 'url', url: img.url } });
          }
        }
      }
      push('user', blocks);
      continue;
    }

    const t = typeof m.content === 'string' ? m.content : '';
    if (t) push('user', [{ type: 'text', text: t }]);
  }

  if (out.length && out[0].role !== 'user') {
    out.unshift({ role: 'user', content: [{ type: 'text', text: '（会话开始）' }] });
  }
  return { system: sysParts.join('\n\n'), messages: out };
}

/** OpenAI 形状的 tools → Anthropic 的 { name, description, input_schema }。 */
export function toAnthropicTools(tools) {
  const out = [];
  for (const t of (tools || [])) {
    if (!t) continue;
    const fn = t.function || t;
    if (!fn.name) continue;
    out.push({
      name: fn.name,
      description: fn.description || '',
      input_schema: fn.parameters || fn.input_schema || { type: 'object', properties: {} },
    });
  }
  return out;
}

/** OpenAI 形状的 messages / tools → Gemini generateContent 请求体。 */
export function toGeminiRequest(messages, tools, opts = {}) {
  const sysParts = [];
  const rawContents = [];
  const callNames = new Map();

  const hasFnCall = (c) => Boolean(c && Array.isArray(c.parts) && c.parts.some((p) => p && p.functionCall));
  const hasFnResp = (c) => Boolean(c && Array.isArray(c.parts) && c.parts.some((p) => p && p.functionResponse));

  const pushTurn = (role, parts, kind = 'text') => {
    if (!parts.length) return;
    const last = rawContents[rawContents.length - 1];
    if (last && last.role === role) {
      // 同类才合并：绝不把 functionResponse 与普通 user 文本拼在同一个 turn 里，
      // 也不把裸 text 与 functionCall 跨步胡乱拼接导致违反 Gemini 严格回合序
      if (kind === 'fnResp' && hasFnResp(last)) {
        last.parts = last.parts.concat(parts);
        return;
      }
      if (kind === 'text' && !hasFnResp(last) && !hasFnCall(last)) {
        last.parts = last.parts.concat(parts);
        return;
      }
      if (role === 'user' && hasFnResp(last) && kind === 'text') {
        rawContents.push({ role: 'model', parts: [{ text: '（上一步工具执行记录完毕）' }] });
        rawContents.push({ role: 'user', parts });
        return;
      }
      if (role === 'model' && !hasFnCall(last) && kind === 'fnCall') {
        last.parts = last.parts.concat(parts);
        return;
      }
    }
    rawContents.push({ role, parts });
  };

  // ★ 包尾：作为最后一条 user 接在正文后（与前一个 user 回合合并成最后一个 part），systemInstruction 只含正文
  const composed = attachRuntimeTail(messages || [], opts.runtimeTail);

  for (const m of composed.messages) {
    if (!m) continue;
    if (m.role === 'system') {
      const s = Array.isArray(m.content)
        ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : String(m.content || '');
      if (s) sysParts.push(s);
      continue;
    }

    if (m.role === 'assistant') {
      const parts = [];
      const t = typeof m.content === 'string' ? stripHistoricalInlineToolMarkup(m.content) : '';
      if (t) parts.push({ text: t });
      let sawCall = false;
      for (const c of (Array.isArray(m.tool_calls) ? m.tool_calls : [])) {
        const fn = (c && c.function) || {};
        const args = parseToolCallArgsObject(fn.arguments);
        if (c.id && fn.name) callNames.set(c.id, fn.name);
        parts.push({ functionCall: { name: fn.name || '', args } });
        sawCall = true;
      }
      pushTurn('model', parts, sawCall ? 'fnCall' : 'text');
      continue;
    }

    if (m.role === 'tool') {
      const fnName = m.name || callNames.get(m.tool_call_id) || 'tool_result';
      let responseObj;
      try {
        const parsed = typeof m.content === 'string' ? JSON.parse(m.content) : m.content;
        responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed };
      } catch {
        responseObj = { result: String(m.content == null ? '' : m.content) };
      }
      pushTurn('user', [{ functionResponse: { name: fnName, response: responseObj } }], 'fnResp');
      continue;
    }

    if (Array.isArray(m.content)) {
      const parts = [];
      for (const b of m.content) {
        if (!b) continue;
        if (b.type === 'text' && b.text) parts.push({ text: String(b.text) });
        else if (b.type === 'image' || b.type === 'image_url') {
          const img = normalizeImageBlock(b);
          if (img && img.data) {
            parts.push({ inlineData: { mimeType: img.mediaType || 'image/png', data: img.data } });
          } else if (img && img.url) {
            parts.push({ fileData: { fileUri: img.url } });
          }
        }
      }
      pushTurn('user', parts, 'text');
      continue;
    }

    const t = typeof m.content === 'string' ? m.content : '';
    if (t) pushTurn('user', [{ text: t }], 'text');
  }

  // ★ Gemini 协议严格合法化（防跨底模切换 / 检查点压缩后首帧为 model(functionCall) / 孤立或中断工具调用引发 HTTP 400）：
  //   1. contents 必须以普通 user 回合开头；
  //   2. 每个 model(functionCall) 必须紧跟在 user 或 functionResponse 之后，且后接 functionResponse；
  //      否则将不合法的历史工具调用/结果安全降级为纯文本摘要，永不触发 INVALID_ARGUMENT 400。
  const contents = [];
  const pushClean = (role, parts) => {
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role && !hasFnCall(prev) && !hasFnResp(prev)
      && !parts.some((p) => p && (p.functionCall || p.functionResponse))) {
      prev.parts = prev.parts.concat(parts);
      return;
    }
    contents.push({ role, parts });
  };

  if (rawContents.length > 0 && (rawContents[0].role !== 'user' || hasFnResp(rawContents[0]))) {
    contents.push({ role: 'user', parts: [{ text: '（延续上文检查点继续对话）' }] });
  }

  for (let i = 0; i < rawContents.length; i++) {
    const cur = rawContents[i];
    const next = rawContents[i + 1] || null;
    const prev = contents[contents.length - 1] || null;

    if (cur.role === 'model' && hasFnCall(cur)) {
      const prevOk = Boolean(prev && prev.role === 'user');
      const nextOk = Boolean(next && next.role === 'user' && hasFnResp(next));
      if (prevOk && nextOk) {
        contents.push(cur);
      } else {
        const names = cur.parts.filter((p) => p && p.functionCall).map((p) => p.functionCall.name).filter(Boolean);
        const textParts = cur.parts.filter((p) => p && p.text).map((p) => p.text).join('\n');
        const fallback = [textParts, names.length ? `[历史工具调用: ${names.join(', ')}]` : ''].filter(Boolean).join('\n');
        if (fallback) pushClean('model', [{ text: fallback }]);
      }
      continue;
    }

    if (cur.role === 'user' && hasFnResp(cur)) {
      const prevOk = Boolean(prev && prev.role === 'model' && hasFnCall(prev));
      if (prevOk) {
        contents.push(cur);
      } else {
        const summary = cur.parts
          .filter((p) => p && p.functionResponse)
          .map((p) => `[历史工具结果 ${p.functionResponse.name}]: ${JSON.stringify(p.functionResponse.response).slice(0, 300)}`)
          .join('\n');
        if (summary) pushClean('user', [{ text: summary }]);
      }
      continue;
    }

    pushClean(cur.role, cur.parts);
  }

  if (!contents.length) contents.push({ role: 'user', parts: [{ text: '（会话开始）' }] });
  const req = {
    contents,
    generationConfig: {
      maxOutputTokens: opts.maxTokens == null ? 4096 : opts.maxTokens,
      temperature: opts.temperature == null ? 0.7 : opts.temperature,
    },
  };
  const eff = normalizeReasoningEffort(opts.reasoningEffort);
  if (eff && Object.prototype.hasOwnProperty.call(GEMINI_THINKING_BUDGETS, eff)) {
    const budget = GEMINI_THINKING_BUDGETS[eff];
    req.generationConfig.thinkingConfig = eff === 'off'
      ? { thinkingBudget: 0 }
      : { thinkingBudget: budget, includeThoughts: true };
  }
  if (sysParts.length) req.systemInstruction = { parts: [{ text: sysParts.join('\n\n') }] };
  const decls = [];
  const normalizedTools = canonicalizeTools(tools);
  for (const t of normalizedTools) {
    if (!t) continue;
    const fn = t.function || t;
    if (!fn.name) continue;
    decls.push({
      name: fn.name,
      description: fn.description || '',
      parameters: fn.parameters || fn.input_schema || { type: 'object', properties: {} },
    });
  }
  if (decls.length) req.tools = [{ functionDeclarations: decls }];
  if (composed.tail) {
    const lastContent = contents[contents.length - 1];
    markRuntimeTail(req, {
      protocol: 'gemini',
      tailStart: composed.tailStart,
      wireIndex: contents.length - 1,
      prefixBlocks: lastContent?.parts?.findLastIndex(p => p?.text === composed.tail.text) ?? -1,
      partIndex: lastContent ? lastContent.parts.length - 1 : 0,
      mode: lastContent && lastContent.parts.length > 1 ? 'merged-part' : 'message',
      chars: composed.tail.chars,
      sections: composed.tail.sections.map((s) => s.id),
    });
  }
  return req;
}

function normalizeProviderProfile(id, raw, fallbackAuthStyle = '') {
  const r = raw || {};
  const protocol = normalizeProtocol(r.protocol);
  const pid = String(id || r.provider || (protocol === 'anthropic' ? 'anthropic' : protocol === 'gemini' ? 'gemini' : 'deepseek-official')).trim();
  const preset = resolveProviderPreset(pid);
  const models = Array.isArray(r.models) && r.models.length
    ? r.models.map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean)
    : (preset ? preset.models.map((m) => m.id) : (r.model ? [String(r.model)] : []));
  const explicitAuth = r.authStyle != null && String(r.authStyle).trim()
    ? String(r.authStyle).trim().toLowerCase()
    : (fallbackAuthStyle ? String(fallbackAuthStyle).trim().toLowerCase() : '');
  return {
    id: pid,
    name: String(r.providerName || r.name || (preset && preset.name) || pid),
    protocol,
    baseUrl: normalizeBaseUrl(r.baseUrl, protocol, pid),
    apiKey: typeof r.apiKey === 'string' ? r.apiKey : '',
    apiKeySource: r.apiKeySource || (r.apiKey ? 'config' : 'none'),
    apiKeyRef: typeof r.apiKeyRef === 'string' ? r.apiKeyRef : '',
    model: String(r.model || (models[0] || (protocol === 'gemini' ? 'gemini-2.5-flash' : protocol === 'anthropic' ? 'claude-sonnet-4-5' : protocol === 'openai-responses' ? 'gpt-5.2' : 'deepseek-chat'))),
    models,
    maxTokens: r.maxTokens == null ? 4096 : Number(r.maxTokens),
    temperature: r.temperature == null ? 0.7 : Number(r.temperature),
    authStyle: explicitAuth || defaultAuthStyleFor(protocol),
    enabled: r.enabled !== false,
    custom: Boolean(r.custom) && !preset,
    createdAt: Number.isFinite(Number(r.createdAt)) && Number(r.createdAt) > 0 ? Number(r.createdAt) : 0,
  };
}

export class LlmClient {
  /**
   * @param {object} opts
   *   兼容单模型写法 { protocol, baseUrl, apiKey, model, maxTokens, temperature, authStyle, stream }
   *   并支持多供应商表 opts.providers ({ [id]: { protocol, baseUrl, apiKey, model, models, ... } } 或数组)
   */
  constructor(opts) {
    this.stat = {
      callSeq: 0,
      calls: 0,
      failures: 0,
      lastCallAt: null,
      lastOkAt: null,
      lastLatencyMs: null,
      lastError: null,
      lastErrorAt: null,
      usage: null,
      usageSeq: 0,
    };
    this.reconfigure(opts);
  }

  /**
   * 原子热重载 LLM 客户端配置（协议 / 供应商 / 端点 / 密钥 / 模型 / 参数 / 多供应商档案）。
   * ★ 完整保留 this.stat 运行统计；若新协议非法则先抛错，不把实例改到半残态。
   */
  reconfigure(nextLlmOpts) {
    const o = nextLlmOpts || {};
    const nextProtocol = normalizeProtocol(o.protocol);
    const nextProvider = String(
      o.provider || (nextProtocol === 'anthropic' ? 'anthropic' : nextProtocol === 'gemini' ? 'gemini' : nextProtocol === 'openai-responses' ? 'openai' : 'deepseek-official')
    ).trim();
    const nextProviderName = String(o.providerName || (resolveProviderPreset(nextProvider)?.name) || nextProvider);
    const nextBaseUrl = normalizeBaseUrl(o.baseUrl, nextProtocol, o.provider ? nextProvider : undefined);
    const nextApiKey = o.apiKey || '';
    const nextModel = o.model || 'deepseek-chat';
    const nextMaxTokens = o.maxTokens == null ? 4096 : Number(o.maxTokens);
    const nextTemperature = o.temperature == null ? 0.7 : Number(o.temperature);
    const nextReasoningEffort = normalizeReasoningEffort(o.reasoningEffort);
    const nextPromptCache = o.promptCache !== undefined
      ? o.promptCache !== false
      : (this.promptCache !== undefined ? this.promptCache : true);
    const nextPromptCacheKey = o.promptCacheKey !== undefined
      ? String(o.promptCacheKey || '').trim()
      : (this.promptCacheKey || '');
    // ★ 2026-12-02 P1 修复：仅显式传了 authStyle 时才跨协议透传；否则按协议选默认值（Anthropic → 'x-api-key'）
    const nextExplicitAuthStyle = o.authStyle != null && String(o.authStyle).trim()
      ? String(o.authStyle).trim().toLowerCase()
      : '';
    const nextAuthStyle = nextExplicitAuthStyle || defaultAuthStyleFor(nextProtocol);
    const nextStream = o.stream !== undefined
      ? o.stream !== false
      : (this.stream !== undefined ? this.stream : true);

    const nextProviders = new Map();
    const defaultProfile = normalizeProviderProfile(nextProvider, {
      provider: nextProvider,
      providerName: nextProviderName,
      protocol: nextProtocol,
      baseUrl: o.baseUrl,
      apiKey: nextApiKey,
      apiKeySource: o.apiKeySource || (nextApiKey ? 'config' : 'none'),
      apiKeyRef: o.apiKeyRef || '',
      model: nextModel,
      models: o.models,
      maxTokens: nextMaxTokens,
      temperature: nextTemperature,
      authStyle: nextAuthStyle,
      enabled: true,
      custom: Boolean(o.custom),
      createdAt: Number(o.createdAt || 0),
    }, nextExplicitAuthStyle);
    defaultProfile.baseUrl = nextBaseUrl;
    nextProviders.set(defaultProfile.id, defaultProfile);

    if (o.providers && typeof o.providers === 'object') {
      const entries = Array.isArray(o.providers)
        ? o.providers.filter((x) => x && x.id).map((x) => [x.id, x])
        : Object.entries(o.providers);
      for (const [id, spec] of entries) {
        if (!spec || typeof spec !== 'object') continue;
        try {
          const prof = normalizeProviderProfile(id, spec, nextExplicitAuthStyle);
          nextProviders.set(prof.id, prof);
        } catch { /* 坏 provider 项跳过，不炸启动或热重载 */ }
      }
    }

    // 全部计算完成后一次性原子提交，保留 this.stat 不丢失
    this.protocol = nextProtocol;
    this.provider = nextProvider;
    this.providerName = nextProviderName;
    this.baseUrl = nextBaseUrl;
    this.apiKey = nextApiKey;
    this.model = nextModel;
    this.maxTokens = nextMaxTokens;
    this.temperature = nextTemperature;
    this.reasoningEffort = nextReasoningEffort;
    this.promptCache = nextPromptCache;
    this.promptCacheKey = nextPromptCacheKey;
    this._explicitAuthStyle = nextExplicitAuthStyle;
    this.authStyle = nextAuthStyle;
    this.stream = nextStream;
    this.providers = nextProviders;

    return {
      ok: true,
      provider: this.provider,
      protocol: this.protocol,
      model: this.model,
      ready: this.ready(),
    };
  }

  /** 拒收「工具结果 → user」的严格模板端点（地址 + 模型）；记住后包尾直接并进工具结果，不再先吃一次 400。 */
  #strictTailTemplates = new Set();

  /** 解析单次调用最终生效的供应商档案（支持传 provider / model / protocol / baseUrl / apiKey / reasoningEffort 覆盖）。 */
  resolveProfile(callOpts) {
    const c = callOpts && typeof callOpts === 'object' ? callOpts : null;
    const defaultProf = {
      id: this.provider,
      name: this.providerName,
      protocol: this.protocol,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      model: this.model,
      maxTokens: this.maxTokens,
      temperature: this.temperature,
      reasoningEffort: this.reasoningEffort || '',
      promptCache: this.promptCache,
      promptCacheKey: this.promptCacheKey || '',
      authStyle: this.authStyle,
      signal: null,
    };
    if (!c) return defaultProf;

    const reqProvider = c.provider ? String(c.provider).trim() : '';
    let baseProf = defaultProf;
    if (reqProvider && this.providers.has(reqProvider)) {
      baseProf = this.providers.get(reqProvider);
    } else if (reqProvider) {
      const preset = resolveProviderPreset(reqProvider);
      if (preset && this.providers.has(preset.id)) {
        baseProf = this.providers.get(preset.id);
      } else if (c.apiKey || c.baseUrl || (preset && isKeylessProfile(preset))) {
        const resolvedId = (preset && preset.id) || reqProvider;
        const protocol = c.protocol ? normalizeProtocol(c.protocol) : (preset ? normalizeProtocol(preset.protocol) : this.protocol);
        baseProf = {
          id: resolvedId,
          name: (preset && preset.name) || reqProvider,
          protocol,
          baseUrl: normalizeBaseUrl(c.baseUrl, protocol, resolvedId),
          apiKey: c.apiKey || '',
          model: c.model || (preset && preset.models[0] && preset.models[0].id) || this.model,
          maxTokens: this.maxTokens,
          temperature: this.temperature,
          authStyle: this._explicitAuthStyle || defaultAuthStyleFor(protocol),
        };
      }
    }

    const protocol = c.protocol ? normalizeProtocol(c.protocol) : baseProf.protocol;
    const baseUrl = c.baseUrl != null && String(c.baseUrl).trim()
      ? normalizeBaseUrl(c.baseUrl, protocol, baseProf.id)
      : baseProf.baseUrl;
    const explicitCallAuth = c.authStyle != null && String(c.authStyle).trim()
      ? String(c.authStyle).trim().toLowerCase()
      : '';
    // 如果调用时切了协议且没显式指定 authStyle，按新协议取默认值（而不是沿用旧协议默认）
    const resolvedAuthStyle = explicitCallAuth
      || (c.protocol && protocol !== baseProf.protocol ? (this._explicitAuthStyle || defaultAuthStyleFor(protocol)) : (baseProf.authStyle || defaultAuthStyleFor(protocol)));
    const resolvedModel = c.model ? String(c.model) : baseProf.model;
    const supportedEfforts = resolveSupportedReasoningEfforts(baseProf.id, resolvedModel);
    const supportsAdjustable = supportedEfforts.some((lv) => lv !== 'off');
    const rawEffort = c.reasoningEffort !== undefined ? c.reasoningEffort : this.reasoningEffort;
    const clampedEffort = clampReasoningEffort(rawEffort, supportedEfforts);
    const resolvedEffort = supportsAdjustable ? clampedEffort : '';
    const resolvedCacheKey = c.promptCacheKey !== undefined
      ? String(c.promptCacheKey || '').trim()
      : (this.promptCacheKey || '');
    return {
      id: baseProf.id,
      name: baseProf.name,
      protocol,
      baseUrl,
      apiKey: c.apiKey != null ? String(c.apiKey) : baseProf.apiKey,
      model: resolvedModel,
      maxTokens: c.maxTokens != null ? Number(c.maxTokens) : baseProf.maxTokens,
      temperature: c.temperature != null ? Number(c.temperature) : baseProf.temperature,
      reasoningEffort: resolvedEffort,
      promptCache: c.promptCache !== undefined ? Boolean(c.promptCache) : this.promptCache,
      promptCacheKey: resolvedCacheKey,
      authStyle: resolvedAuthStyle,
      signal: c.signal || null,
      // ★ 包尾（agent/runtime-tail.mjs）：只随单次调用走，由各协议的报文组装接在正文最后
      runtimeTail: resolveRuntimeTail(c.runtimeTail),
    };
  }

  /** 是否至少有一个可用供应商（或默认配置已配 key；本机免 key 端点也算 —— 见 isKeylessProfile）。 */
  ready(providerId) {
    if (providerId) {
      const key = String(providerId).trim();
      let p = this.providers.get(key);
      if (!p) {
        const preset = resolveProviderPreset(key);
        if (preset) p = this.providers.get(preset.id);
      }
      return Boolean(p && p.enabled && p.baseUrl && (p.apiKey || isKeylessProfile(p)));
    }
    if (this.baseUrl && (this.apiKey || isKeylessProfile({ id: this.provider, baseUrl: this.baseUrl, protocol: this.protocol }))) return true;
    for (const p of this.providers.values()) {
      if (p.enabled && p.baseUrl && (p.apiKey || isKeylessProfile(p))) return true;
    }
    return false;
  }

  /** 返回所有已配供应商与内置预设清单（绝不含密钥原文）。 */
  listProviders() {
    const seen = new Set();
    const out = [];
    for (const p of this.providers.values()) {
      seen.add(p.id);
      out.push({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        defaultModel: p.model,
        models: p.models.slice(),
        configured: Boolean(p.enabled && p.baseUrl && (p.apiKey || isKeylessProfile(p))),
        keyless: isKeylessProfile(p),
        active: p.id === this.provider,
        apiKeySource: p.apiKeySource || (p.apiKey ? 'config' : 'none'),
        preset: Boolean(resolveProviderPreset(p.id)),
        custom: Boolean(p.custom),
        createdAt: Number(p.createdAt || 0),
      });
    }
    for (const pre of PROVIDER_PRESETS) {
      if (seen.has(pre.id)) continue;
      out.push({
        id: pre.id,
        name: pre.name,
        protocol: pre.protocol,
        baseUrl: pre.baseUrl,
        defaultModel: pre.models[0] ? pre.models[0].id : '',
        models: pre.models.map((m) => m.id),
        configured: false,
        keyless: isKeylessProfile(pre),
        active: false,
        apiKeySource: 'none',
        preset: true,
        custom: false,
        createdAt: 0,
      });
    }
    return out;
  }

  /** 返回当前已配与可用的模型列表。 */
  listModels(filterProvider) {
    const out = [];
    const want = filterProvider ? String(filterProvider).trim() : '';
    for (const p of this.providers.values()) {
      if (want && p.id !== want) continue;
      if (!p.enabled) continue;
      const list = p.models.length ? p.models : (p.model ? [p.model] : []);
      for (const m of list) {
        const info = resolveStaticModelInfo(p.id, m);
        out.push({
          id: m,
          provider: p.id,
          providerName: p.name,
          protocol: p.protocol,
          model: m,
          name: info.name || m,
          configured: Boolean(p.baseUrl && (p.apiKey || isKeylessProfile(p))),
          inputModalities: info.inputModalities,
          reasoning: info.reasoning,
          supportsReasoning: Boolean(info.supportsReasoning || info.reasoning),
          supportsCache: Boolean(info.supportsCache),
          contextWindow: info.contextWindow,
        });
      }
    }
    return out;
  }

  /** 解析单个模型的能力元数据（视觉模态 / 思考强度 / 上下文窗口）。 */
  resolveModelInfo(providerId, modelId) {
    return resolveStaticModelInfo(providerId || this.provider, modelId || this.model);
  }

  /** 只读运行统计（绝不含密钥）。 */
  stats() {
    const u = this.stat.usage;
    return {
      ready: this.ready(),
      provider: this.provider,
      providerName: this.providerName,
      protocol: this.protocol,
      model: this.model,
      configuredProviders: [...this.providers.values()].filter((p) => p.enabled && (p.apiKey || isKeylessProfile(p))).map((p) => p.id),
      calls: this.stat.calls,
      failures: this.stat.failures,
      lastCallAt: this.stat.lastCallAt,
      lastOkAt: this.stat.lastOkAt,
      lastLatencyMs: this.stat.lastLatencyMs,
      lastError: this.stat.lastError,
      lastErrorAt: this.stat.lastErrorAt,
      usage: u
        ? {
            status: 'ok',
            protocol: u.protocol,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens,
            cacheReadTokens: u.cacheReadTokens,
            cacheWriteTokens: u.cacheWriteTokens,
            cacheMissTokens: u.cacheMissTokens,
            cacheHitRatio: u.cacheHitRatio,
            totalTokens: u.totalTokens,
            at: u.at,
          }
        : { status: 'unavailable', reason: '还没有拿到过 usage（协议没回这个字段）' },
    };
  }

  /**
   * 记一次调用的用量。
   * ★ acc = 本次 chat() 自己的用量账本（{ seq, usage }）：同一个客户端上并发调用时，
   *   各调用的流式分片（Anthropic 的 message_start / message_delta 分两次到）只合并进自己的账本，
   *   不再按「全局最新 callSeq」记 —— 否则 A 的用量会记到后开始的 B 头上，chat() 返回值与遥测一起串号。
   *   this.stat.usage 仍是「最近一次记到的用量」（stats() 展示用），usageSeq 记的是它所属调用的序号。
   */
  #recordUsage(protocol, raw, acc = null, evidenceOnly = false) {
    if (!raw || typeof raw !== 'object') return;
    const pick = (...vals) => { for (const v of vals) if (Number.isFinite(v)) return v; return null; };
    const prompt = pick(raw.prompt_tokens, raw.input_tokens, raw.promptTokenCount, raw.inputTokens);
    const completion = pick(raw.completion_tokens, raw.output_tokens, raw.candidatesTokenCount, raw.outputTokens);
    const thoughts = pick(raw.thoughtsTokenCount, raw.thinking_tokens, raw.reasoning_tokens);
    // ★ 严格分离 cacheRead（仅读命中）与 cacheWrite（新建缓存写入），绝不再把 cache_creation 混进 cacheRead！
    const cacheRead = pick(
      raw.cache_read_input_tokens,
      raw.prompt_cache_hit_tokens,
      raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens,
      raw.input_tokens_details && raw.input_tokens_details.cached_tokens,
      raw.cachedContentTokenCount,
      raw.cacheReadTokens,
    );
    const cacheWrite = pick(
      raw.cache_creation_input_tokens,
      raw.prompt_tokens_details && raw.prompt_tokens_details.cache_creation_tokens,
      raw.cacheWriteTokens,
    );
    const explicitMiss = pick(raw.prompt_cache_miss_tokens, raw.cacheMissTokens);
    // The normalized Responses adapter may have inferred cacheMissTokens.
    // Store provider-supplied values on this request only, including explicit zero.
    if (acc && Number.isSafeInteger(raw.prompt_cache_miss_tokens) && raw.prompt_cache_miss_tokens >= 0) {
      acc.explicitMissTokens = raw.prompt_cache_miss_tokens;
    }
    // Legacy normalized fields may already contain inferred zeros. Only native
    // counters count as evidence. Fragments merge into this attempt's ledger.
    if (acc) {
      const set = (k, ...values) => {
        const n = values.find(x => Number.isSafeInteger(x) && x >= 0);
        if (n != null) acc[k] = n;
      };
      set('explicitReadTokens', raw.cache_read_input_tokens, raw.prompt_cache_hit_tokens,
        raw.prompt_tokens_details?.cached_tokens, raw.input_tokens_details?.cached_tokens,
        raw.cachedContentTokenCount);
      set('explicitWriteTokens', raw.cache_creation_input_tokens,
        raw.prompt_tokens_details?.cache_creation_tokens);
      set('explicitReasoningTokens', raw.thoughtsTokenCount, raw.thinking_tokens,
        raw.reasoning_tokens, raw.completion_tokens_details?.reasoning_tokens,
        raw.output_tokens_details?.reasoning_tokens);
    }
    // Responses still owns its normalized usage. Only explicit counters are shared.
    if (evidenceOnly) return;
    const total = pick(raw.total_tokens, raw.totalTokenCount, raw.totalTokens);
    if (prompt == null && completion == null && thoughts == null && total == null && cacheRead == null && cacheWrite == null) return;

    // ★ Gemini API 对 thoughtsTokenCount 按输出单价全额计费，且 candidatesTokenCount 不含思考 token；
    //   若上游代理已将 thoughts 并入 candidatesTokenCount，则按 totalTokenCount 校验防重复计费。
    let effectiveCompletion = completion;
    if (protocol === 'gemini' && thoughts != null && thoughts > 0) {
      const baseOut = completion != null ? completion : 0;
      const alreadyIncluded = prompt != null && total != null && (prompt + baseOut + thoughts > total + 4);
      effectiveCompletion = alreadyIncluded ? baseOut : (baseOut + thoughts);
    }

    const seq = acc ? acc.seq : this.stat.callSeq;
    const prev = acc
      ? acc.usage
      : ((this.stat.usage && this.stat.usageSeq === seq) ? this.stat.usage : null);
    const rawInput = prompt != null ? prompt : (prev ? prev._rawInputTokens : null);
    const outTok = effectiveCompletion != null ? effectiveCompletion : (prev ? prev.outputTokens : null);
    const readTok = cacheRead != null ? cacheRead : (prev ? prev.cacheReadTokens : 0);
    const writeTok = cacheWrite != null ? cacheWrite : (prev ? prev.cacheWriteTokens : 0);

    // Anthropic 的 input_tokens 不含 cache_read_input_tokens 与 cache_creation_input_tokens，需合并计算有效输入口径；
    // OpenAI / DeepSeek / Gemini 的 prompt_tokens 已包含缓存命中部分。
    let effectiveInput = rawInput;
    let missTok = explicitMiss;
    if (protocol === 'anthropic') {
      if (rawInput != null || readTok > 0 || writeTok > 0) {
        const uncached = rawInput != null ? rawInput : 0;
        effectiveInput = uncached + (readTok || 0) + (writeTok || 0);
        if (missTok == null) missTok = uncached + (writeTok || 0);
      }
    } else if (missTok == null && rawInput != null) {
      missTok = Math.max(0, rawInput - (readTok || 0));
    }

    const hitRatio = (effectiveInput != null && effectiveInput > 0)
      ? Math.max(0, Math.min(1, Number(((readTok || 0) / effectiveInput).toFixed(6))))
      : 0;

    const totalTok = total != null
      ? total
      : ((effectiveInput != null && outTok != null) ? effectiveInput + outTok : (prev ? prev.totalTokens : null));

    const rec = {
      protocol,
      _rawInputTokens: rawInput,
      inputTokens: effectiveInput,
      outputTokens: outTok,
      thoughtsTokens: thoughts != null ? thoughts : (prev && prev.thoughtsTokens != null ? prev.thoughtsTokens : null),
      promptTokens: effectiveInput,
      completionTokens: outTok,
      cacheReadTokens: readTok || 0,
      cacheWriteTokens: writeTok || 0,
      cacheMissTokens: missTok != null ? missTok : (prev ? prev.cacheMissTokens : null),
      cacheHitRatio: hitRatio,
      totalTokens: totalTok,
      at: new Date().toISOString(),
    };
    if (acc) acc.usage = rec;
    this.stat.usage = rec;
    this.stat.usageSeq = seq;
  }

  /** 本次会用到的端点（排障/验收里要能直接看到） */
  endpoint(profOverride) {
    const prof = profOverride || { protocol: this.protocol, baseUrl: this.baseUrl, model: this.model };
    if (prof.protocol === 'anthropic') {
      return prof.baseUrl + (prof.baseUrl.endsWith('/v1') ? '/messages' : '/v1/messages');
    }
    if (prof.protocol === 'gemini') {
      const m = encodeURIComponent(prof.model || 'gemini-2.5-flash');
      return prof.baseUrl + '/models/' + m + (this.stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
    }
    const adapter = prof.protocol !== 'openai' ? getProtocolAdapter(prof.protocol) : null;
    if (adapter) {
      if (typeof adapter.endpoint === 'function') return adapter.endpoint(prof, this.stream);
      return prof.baseUrl;
    }
    return prof.baseUrl + '/chat/completions';
  }

  headers(profOverride) {
    const prof = profOverride || { protocol: this.protocol, apiKey: this.apiKey, authStyle: this.authStyle };
    if (prof.protocol === 'anthropic') {
      const style = String(prof.authStyle || defaultAuthStyleFor('anthropic')).toLowerCase();
      const h = {
        'content-type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
      };
      if (style !== 'bearer') h['x-api-key'] = prof.apiKey;
      if (style === 'bearer' || style === 'both') h['authorization'] = 'Bearer ' + prof.apiKey;
      return h;
    }
    if (prof.protocol === 'gemini') {
      return {
        'Content-Type': 'application/json',
        'x-goog-api-key': prof.apiKey,
      };
    }
    const adapter = prof.protocol !== 'openai' ? getProtocolAdapter(prof.protocol) : null;
    if (adapter && typeof adapter.headers === 'function') {
      return adapter.headers(prof);
    }
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + prof.apiKey,
    };
  }

  /**
   * 一次调用。
   * @param messages  OpenAI 格式的消息数组
   * @param tools     工具 spec 数组（可为空）
   * @param onDelta   流式回调 (chunk) => void，chunk = { type:'text'|'reasoning', delta }
   * @param callOpts  可选覆盖：{ provider, model, protocol, baseUrl, apiKey, maxTokens, temperature, reasoningEffort }
   */
  async chat(messages, tools, onDelta, callOpts, retry = null) {
    const t0 = Date.now();
    this.stat.callSeq++;
    this.stat.calls++;
    this.stat.lastCallAt = new Date(t0).toISOString();
    // ★ 本次调用自己的用量账本：并发调用各记各的（见 #recordUsage）
    const usageAcc = { seq: this.stat.callSeq, usage: null, wireTelemetry: null, sends: 0 };
    // Optional per-call transport; never stored in the client, usage record or config.
    if (typeof callOpts?.fetchImpl === 'function') Object.defineProperty(usageAcc, 'fetchImpl', {value:callOpts.fetchImpl});
    // The saved-chat host needs a positive end signal before journaling text.
    // Other callers can continue to opt into the transport's loose SSE parsing.
    if(callOpts?.requireComplete===true)Object.defineProperty(usageAcc,'requireComplete',{value:true});
    let firstModelEventMs = null;
    // Retain the old wire-only field for API compatibility. Host emission can be later.
    let visibleBodyTtftMs = null;
    let firstBodyDeltaMs = null;
    const rawOnDelta = onDelta;
    const latencyWrappedOnDelta = (chunk) => {
      const elapsed = Date.now() - t0;
      if (firstModelEventMs === null) firstModelEventMs = elapsed;
      if (firstBodyDeltaMs == null && chunk?.type === 'text' &&
          typeof chunk.delta === 'string' && /\S/u.test(chunk.delta)) firstBodyDeltaMs = elapsed;
      if (visibleBodyTtftMs === null && chunk && chunk.type === 'text' && String(chunk.delta || '').length > 0) {
        visibleBodyTtftMs = elapsed;
      }
      if (rawOnDelta) return rawOnDelta(chunk);
    };
    // ★ Powertools 请求遥测：只观察时间 / 用量 / 结果，不碰提示词与回复；记账出错不影响调用
    const tap = tapLlmRequest(this, callOpts, latencyWrappedOnDelta, t0);
    const hasOfferedTools = Array.isArray(tools) && tools.length > 0;
    const inlineStreamGate = createInlineToolStreamGate(tap.onDelta, { enabled: true });
    onDelta = inlineStreamGate.onDelta;
    try {
      const prof = this.resolveProfile(callOpts);
      usageAcc.protocolCode = ['openai', 'anthropic', 'gemini', 'openai-responses'].indexOf(prof.protocol) + 1;
      if (!prof.baseUrl || !prof.apiKey) {
        // 本机免 key 端点（Ollama / LM Studio / vLLM / 任何回环地址服务）给占位 key
        if (isKeylessProfile(prof)) prof.apiKey = prof.apiKey || 'local';
        else throw new Error('LLM 未配置：缺 baseUrl 或 apiKey（provider=' + prof.id + '）');
      }
      let r;
      if (prof.protocol === 'anthropic') r = await this.#chatAnthropic(messages, tools, onDelta, prof, usageAcc);
      else if (prof.protocol === 'gemini') r = await this.#chatGemini(messages, tools, onDelta, prof, usageAcc);
      else if (prof.protocol === 'openai') r = await this.#chatOpenAI(messages, tools, onDelta, prof, usageAcc);
      else {
        const adapter = getProtocolAdapter(prof.protocol);
        if (!adapter || typeof adapter.chatStream !== 'function') {
          throw new Error('未知协议：' + prof.protocol);
        }
        // Other adapters may use their own transport; do not assert an attempt count.
        if (!usageAcc.protocolCode) usageAcc.sends = null;
        r = await adapter.chatStream({
          profile: prof,
          messages,
          tools,
          onDelta,
          signal: prof.signal,
          fetchImpl: prof.protocol === 'openai-responses'
            ? (...args) => requestFetch(usageAcc, ...args) : globalThis.fetch,
          stream: this.stream,
          ...(prof.protocol === 'openai-responses' ? {
            observeUsage: raw => this.#recordUsage(prof.protocol, raw, usageAcc, true),
          } : {}),
        });
        if (r && r.usage) this.#recordUsage(prof.protocol, r.usage, usageAcc);
      }
      if (prof.signal?.aborted) {
        const err = new Error('request aborted');
        err.name = 'AbortError';
        throw err;
      }
      // ★ 内联工具标记兜底恢复（防 WorkBuddy / DeepSeek V4.1 Flash / 兼容网关把 <｜DSML｜ calls> 或 <tool_call> 漏进正文导致流式吐乱码并卡死停轮）
      let recoveredInline = null;
      let recoveredTools = false;
      if (r && typeof r.text === 'string' && r.text) {
        const existingCalls = Array.isArray(r.toolCalls) ? r.toolCalls : [];
        if (existingCalls.length === 0 && hasOfferedTools) {
          const rec = extractInlineToolCalls(r.text, tools);
          if (rec.matched) {
            recoveredInline = rec;
            recoveredTools = rec.toolCalls.length > 0;
            r = {
              ...r,
              text: rec.cleanText,
              ...(rec.toolCalls.length > 0 ? {
                toolCalls: rec.toolCalls,
                finishReason: 'tool_calls',
              } : {}),
            };
          }
        } else if (existingCalls.length > 0 || r.text.includes('DSML')) {
          const rec = extractInlineToolCalls(r.text, hasOfferedTools ? tools : []);
          if (rec.matched) {
            recoveredInline = rec;
            r = { ...r, text: rec.cleanText };
          }
        }
      }
      inlineStreamGate.finalize({ recovered: recoveredInline, tools: hasOfferedTools ? tools : [] });
      this.stat.lastLatencyMs = Date.now() - t0;
      this.stat.lastOkAt = new Date().toISOString();
      const u = usageAcc.usage;
      const usage = u
        ? {
            protocol: u.protocol,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens,
            cacheReadTokens: u.cacheReadTokens,
            cacheWriteTokens: u.cacheWriteTokens,
            cacheMissTokens: u.cacheMissTokens,
            cacheHitRatio: u.cacheHitRatio,
            totalTokens: u.totalTokens,
            reasoningTokens: u.thoughtsTokens != null ? u.thoughtsTokens : null,
          }
        : null;
      const wireTelemetry = {
        ...(usageAcc.wireTelemetry || { protocol: prof.protocol || null, wirePrefixHash: null, runtimeTailChars: 0, runtimeTailSections: [] }),
        firstModelEventMs,
        visibleBodyTtftMs, firstBodyDeltaMs,
        reasoningTokens: usage ? usage.reasoningTokens : null,
      };
      tap.ok(usage, {
        flow: requestFlow(usageAcc, retry, r, recoveredTools),
        wirePrefixHash: wireTelemetry.wirePrefixHash,
        firstBodyDeltaMs, firstModelEventMs,
        explicitReadTokens: usageAcc.explicitReadTokens ?? null,
        explicitWriteTokens: usageAcc.explicitWriteTokens ?? null,
        reasoningTokens: usageAcc.explicitReasoningTokens ?? null,
        runtimeTailChars: usageAcc.wireTelemetry?.runtimeTailChars ?? null,
        explicitMissTokens: usageAcc.explicitMissTokens ?? null,
      });
      return { ...r, usage, wireTelemetry };
    } catch (e) {
      this.stat.failures++;
      this.stat.lastLatencyMs = Date.now() - t0;
      this.stat.lastError = safeErrorText(e);
      this.stat.lastErrorAt = new Date().toISOString();
      tap.fail(e, requestFlow(usageAcc, retry));
      throw e;
    }
  }

  /** 构造 OpenAI / DeepSeek 请求体（含规范化 tools[]、stream_options、思考强度与可选 prompt_cache_key）。 */
  buildOpenAIBody(messages, tools, profOverride) {
    const prof = profOverride || this.resolveProfile();
    // ★ 包尾：请求 = 正文 + 包尾，按记下的包尾起点一次切开 —— 正文原样转换，包尾单独接在最后
    const req = attachRuntimeTail(messages, prof.runtimeTail);
    const wireMessages = toOpenAIMessages(cutRuntimeTail(req.messages, req.tailStart));
    const tailPlacement = req.tail ? appendTailToOpenAIMessages(wireMessages, req.tail.text, req.tail.images) : null;
    const body = {
      model: prof.model,
      messages: wireMessages,
      stream: this.stream,
      max_tokens: prof.maxTokens,
      temperature: prof.temperature,
    };
    if (tailPlacement) {
      markRuntimeTail(body, {
        protocol: 'openai',
        tailStart: req.tailStart,
        ...tailPlacement,
        chars: req.tail.chars,
        sections: req.tail.sections.map((s) => s.id),
      });
    }
    if (this.stream) {
      body.stream_options = { include_usage: true };
    }

    const supportedEfforts = resolveSupportedReasoningEfforts(prof.id || prof.provider, prof.model);
    const supportsAdjustable = supportedEfforts.some((lv) => lv !== 'off');
    const eff = supportsAdjustable ? clampReasoningEffort(prof.reasoningEffort, supportedEfforts) : '';
    const isWorkBuddy = String(prof.id || prof.provider || '').toLowerCase() === 'workbuddy'
      || /127\.0\.0\.1:7863|workbuddy/i.test(String(prof.baseUrl || ''));
    const isRefuseless = String(prof.id || prof.provider || '').toLowerCase() === 'refuseless'
      || /api\.refuseless\.com/i.test(String(prof.baseUrl || ''));
    if (eff) {
      if (isWorkBuddy) {
        // WorkBuddy 本地代理（wb2api）原生识别 reasoning_effort（含 'none' 关闭思考与 'max' 档位），
        // 显式透传避免代理因缺省参数私自抬升到 default_effort=high。
        body.reasoning_effort = eff === 'off' ? 'none' : eff;
      } else if (isRefuseless) {
        // Refuseless 网关用 reasoning_effort='none' 真实关闭可关思考模型（deepseek-v4.1-flash-abliterated / qwen4-35b-abliterated）。
        body.reasoning_effort = eff === 'off' ? 'none' : (eff === 'max' ? 'high' : eff);
      } else if (isDeepSeekProfile(prof)) {
        const isFixedReasoner = /reasoner|\br1\b/i.test(String(prof.model || ''));
        if (eff === 'off') {
          if (!isFixedReasoner) {
            body.thinking = { type: 'disabled' };
          }
        } else if (isDeepSeekV4OrFlashModel(prof.model)) {
          // DeepSeek V4 / V4.1 / Flash：透传细粒度 reasoning_effort（非官方兼容中转直接生效；
          // 官方 api.deepseek.com 同步保留 thinking: { type: 'enabled' }，若任一参数报 400 由 #chatOpenAI 自动降级重试）。
          body.reasoning_effort = eff === 'max' ? 'high' : eff;
          if (isOfficialDeepSeekEndpoint(prof)) {
            body.thinking = { type: 'enabled' };
          }
        } else {
          body.thinking = { type: 'enabled' };
        }
      } else {
        if (eff !== 'off') {
          body.reasoning_effort = eff === 'max' ? 'high' : eff;
        }
      }
    }

    if (prof.promptCache !== false && prof.promptCacheKey && (isNativeOpenAIProfile(prof) || prof.forcePromptCacheKey === true)) {
      body.prompt_cache_key = String(prof.promptCacheKey).slice(0, 128);
    }

    const canonTools = canonicalizeTools(tools);
    if (canonTools.length) {
      body.tools = canonTools;
      applyToolReplay(messages, body, prof);
      body.tool_choice = 'auto';
    }
    // ★ 这个端点之前明确拒收过「工具结果 → user」：包尾直接并进最后一条工具结果（见 #chatOpenAI 的严格模板兜底）
    if (tailPlacement && this.#strictTailTemplates.has(strictTemplateKey(prof))) {
      return mergeTailIntoToolResult(body) || body;
    }
    return body;
  }

  async #chatOpenAI(messages, tools, onDelta, prof, usageAcc = null) {
    let body = this.buildOpenAIBody(messages, tools, prof);
    const initialWire = body;
    if (usageAcc) {
      const rtMeta = readRuntimeTailMeta(body);
      usageAcc.wireTelemetry = {
        protocol: 'openai',
        wirePrefixHash: computeWirePrefixHash('openai', body),
        runtimeTailChars: (rtMeta && Number(rtMeta.chars)) || 0,
        runtimeTailSections: (rtMeta && Array.isArray(rtMeta.sections)) ? rtMeta.sections : [],
      };
    }
    const url = this.endpoint(prof);
    const isReplayRequest = b => (prof.id || prof.provider) === 'workbuddy' && b.messages.some(m => typeof m.reasoning_content === 'string');
    const withoutReplay = b => ({...b,messages:b.messages.map(({reasoning_content,...rest})=>rest)});
    const headers = this.headers(prof);
    const fetchOpts = (b) => ({
      method: 'POST',
      headers,
      body: JSON.stringify(b),
      ...(prof.signal ? { signal: prof.signal } : {}),
    });

    let resp = await requestFetch(usageAcc, url, fetchOpts(body));

    // ★ 严格聊天模板兜底（包尾改造的配套）：包尾在工具结果之后单独成一条 user，少数本地模型的模板会拒收。
    //   只在服务商明确报「角色顺序 / 模板渲染」错时，把包尾并进最后一条工具结果重发一次；成功了按「地址 + 模型」记住，
    //   之后的请求直接并（不再每步先吃一次 400）。不是这类错误就把报错原样交给下面的降级逻辑。
    if (!resp.ok && STRICT_TEMPLATE_STATUSES.has(resp.status)) {
      const merged = mergeTailIntoToolResult(body);
      if (merged) {
        const errText = await resp.text().catch(() => '');
        if (STRICT_TEMPLATE_REJECT_RE.test(errText)) {
          body = merged;
          resp = await requestFetch(usageAcc, url, fetchOpts(body));
          if (resp.ok) {
            if (this.#strictTailTemplates.size >= 64) this.#strictTailTemplates.clear();
            this.#strictTailTemplates.add(strictTemplateKey(prof));
          }
        } else {
          resp = new Response(errText, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
        }
      }
    }

    // ★ 兼容中转站优雅降级：若上游不支持 stream_options / reasoning_effort / thinking / prompt_cache_key 报 400，
    //   精确剥离不支持的扩展字段（DeepSeek reasoning_effort 单独报 400 时先回退为 thinking:{type:'enabled'}，若仍 400 再彻底剥离），
    //   绝不让用户对话直接报错失败。
    let fallbackToThinkingTried = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (resp.ok || resp.status !== 400) break;
      if (!(body.stream_options || body.thinking || body.prompt_cache_key || body.reasoning_effort)) break;
      const errText = await resp.text().catch(() => '');
      const retryBody = markRuntimeTail({ ...body }, readRuntimeTailMeta(body));
      // Only retry an explicit pre-execution rejection. Never rerun a tool.
      if (isReplayRequest(body) && /reasoning_content|context.{0,20}(?:limit|length|exceed)|too many tokens/i.test(errText)) {
        body = markRuntimeTail(withoutReplay(body), readRuntimeTailMeta(body));
        if (usageAcc?.wireTelemetry) usageAcc.wireTelemetry.replayRejected = true;
        resp = await requestFetch(usageAcc, url, fetchOpts(body));
        continue;
      }
      const hadThinking = Boolean(retryBody.thinking);
      let stripped = false;
      const genericUnknown = /unknown|unrecognized|extra_forbidden|not\s+supported|unsupported|invalid\s+param|unexpected/i.test(errText);
      const mentionsStreamOptions = /stream_options|include_usage/i.test(errText);
      const mentionsThinking = /thinking/i.test(errText);
      const mentionsReasoningEffort = /reasoning_effort|reasoning\s+effort/i.test(errText);
      const mentionsPromptCacheKey = /prompt_cache_key/i.test(errText);
      const mentionsSpecific = mentionsStreamOptions || mentionsThinking || mentionsReasoningEffort || mentionsPromptCacheKey;
      const wildcardStrip = !mentionsSpecific && genericUnknown;

      if (retryBody.stream_options && (mentionsStreamOptions || wildcardStrip)) {
        delete retryBody.stream_options;
        stripped = true;
      }
      if (hadThinking && (mentionsThinking || wildcardStrip)) {
        delete retryBody.thinking;
        stripped = true;
      }
      if (retryBody.reasoning_effort && (mentionsReasoningEffort || wildcardStrip)) {
        delete retryBody.reasoning_effort;
        stripped = true;
        // 仅当错误明确指向 reasoning_effort 且原本未传 thinking 且错误未拒绝 thinking 时，DeepSeek 尝试降级回 thinking:{type:'enabled'}
        const wantEff = normalizeReasoningEffort(prof.reasoningEffort);
        if (
          isDeepSeekProfile(prof)
          && !hadThinking
          && !retryBody.thinking
          && !mentionsThinking
          && mentionsReasoningEffort
          && !fallbackToThinkingTried
          && wantEff
          && wantEff !== 'off'
        ) {
          retryBody.thinking = { type: 'enabled' };
          fallbackToThinkingTried = true;
        }
      }
      if (retryBody.prompt_cache_key && (mentionsPromptCacheKey || wildcardStrip)) {
        delete retryBody.prompt_cache_key;
        stripped = true;
      }
      if (!stripped && (retryBody.stream_options || retryBody.thinking || retryBody.reasoning_effort || retryBody.prompt_cache_key)) {
        // 某些简陋网关只返回 "bad request" 而不指明字段名，仍优雅去掉全部扩展字段重试一次
        delete retryBody.stream_options;
        delete retryBody.reasoning_effort;
        delete retryBody.thinking;
        delete retryBody.prompt_cache_key;
        stripped = true;
      }
      if (stripped) {
        body = !retryBody.reasoning_effort && isReplayRequest(retryBody) ? markRuntimeTail(withoutReplay(retryBody), readRuntimeTailMeta(body)) : retryBody;
        resp = await requestFetch(usageAcc, url, fetchOpts(body));
      } else {
        throw new Error('LLM HTTP 400: ' + providerErrorExcerpt(errText));
      }
    }

    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new Error('LLM HTTP ' + resp.status + ': ' + providerErrorExcerpt(t));
    }

    // Compare the accepted wire, including a strict-template retry.
    if (usageAcc?.wireTelemetry && initialWire !== body) {
      usageAcc.wireTelemetry.wirePrefixHash = computeWirePrefixHash('openai', body);
    }
    if (!this.stream) {
      const j = await resp.json();
      if (usageAcc?.requireComplete && j?.error) throw new Error('incomplete_openai_response');
      if (j && j.usage) this.#recordUsage('openai', j.usage, usageAcc);
      const choice0 = j && j.choices && j.choices[0] ? j.choices[0] : {};
      const finishReason = choice0 && choice0.finish_reason ? String(choice0.finish_reason) : null;
      const msg = choice0 && choice0.message ? choice0.message : {};
      const text = typeof msg.content === 'string' ? msg.content : '';
      const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
      if (reasoning && onDelta) onDelta({ type: 'reasoning', delta: reasoning });
      if (text && onDelta) onDelta({ type: 'text', delta: text });
      const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).map((tc) => {
        let args = {};
        const raw = tc && tc.function ? tc.function.arguments : '';
        try { args = raw ? JSON.parse(raw) : {}; } catch { args = { __raw: raw }; }
        return { id: tc.id || ('call_' + Math.random().toString(36).slice(2, 10)), name: tc.function ? tc.function.name : '', args };
      });
      return { text, reasoning, toolCalls, finishReason };
    }

    let text = '';
    let reasoning = '';
    let finishReason = null;
    let complete = false;
    const strict = usageAcc?.requireComplete === true;
    const calls = [];

    const reader = resp.body.getReader();
    const finish = closeSseOnAbort(reader, prof.signal);
    const dec = new TextDecoder();
    let buf = '';

    let consumed = false;
    try {
    while (true) {
      const { value, done } = await reader.read();
      if (done && !strict) { consumed = true; break; }
      buf += done ? dec.decode()+'\n' : dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (strict && /^event:\s*error$/i.test(line)) throw new Error('incomplete_openai_response');
        if (!line || !line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {complete=true;continue;}
        if (!data) continue;
        let json;
        try { json = JSON.parse(data); } catch {
          if (strict) throw new Error('incomplete_openai_response');
          continue;
        }
        if (strict && (json?.error || json?.type==='error' || (complete && json?.choices?.[0]?.delta?.content)))
          throw new Error('incomplete_openai_response');
        if (json.usage) this.#recordUsage('openai', json.usage, usageAcc);
        const ch = json.choices && json.choices[0];
        if (!ch) continue;
        if (ch.finish_reason) finishReason = String(ch.finish_reason);
        const d = ch.delta || {};

        if (d.content) {
          text += d.content;
          if (onDelta) onDelta({ type: 'text', delta: d.content });
        }
        if (d.reasoning_content) {
          reasoning += d.reasoning_content;
          if (onDelta) onDelta({ type: 'reasoning', delta: d.reasoning_content });
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const i = typeof tc.index === 'number' ? tc.index : calls.length;
            if (!calls[i]) calls[i] = { id: '', name: '', args: '' };
            if (tc.id) calls[i].id = tc.id;
            if (tc.function && tc.function.name) calls[i].name += tc.function.name;
            if (tc.function && tc.function.arguments) calls[i].args += tc.function.arguments;
          }
        }
      }
      if(done){consumed=true;break;}
    }

    } finally { finish(consumed); }
    if(strict && !complete && !finishReason)throw new Error('incomplete_openai_response');

    const toolCalls = calls.filter(Boolean).map((c) => {
      let args = {};
      try { args = c.args ? JSON.parse(c.args) : {}; } catch { args = { __raw: c.args }; }
      return { id: c.id || ('call_' + Math.random().toString(36).slice(2, 10)), name: c.name, args };
    });

    return { text, reasoning, toolCalls, finishReason };
  }

  /**
   * 构造 Anthropic 请求体（含三处原生 cache_control: { type: 'ephemeral' } 断点 + 5 档思考强度预算）。
   *   断点 1：system block 数组尾部；
   *   断点 2：规范化 tools[] 最后一个工具定义；
   *   断点 3：有包尾时打在正文末尾（包尾块之前最后一个非 thinking block，绝不落在包尾里）；
   *          没有包尾时沿用旧口径：倒数第二条稳定历史消息（非最后一条）的最后一个非 thinking block。
   */
  body(messages, tools, profOverride) {
    const prof = profOverride || {
      model: this.model,
      maxTokens: this.maxTokens,
      temperature: this.temperature,
      reasoningEffort: this.reasoningEffort,
      promptCache: this.promptCache,
    };
    const enableCache = prof.promptCache !== false && this.promptCache !== false;
    // ★ 包尾作为最后一条 user 接在正文后：toAnthropicMessages 会把它并进前一条 user（工具结果之后的文本块）
    //   或单独成一条 user，角色交替始终合法，且包尾永远是最后一条消息的最后一个块。
    const req = attachRuntimeTail(messages, prof.runtimeTail);
    const { system, messages: rawMsgs } = toAnthropicMessages(req.messages);

    // 拷贝消息并打 ephemeral 断点 3
    const msgs = rawMsgs.map((m) => ({
      role: m.role,
      content: Array.isArray(m.content) ? m.content.map((blk) => (blk && typeof blk === 'object' ? { ...blk } : blk)) : m.content,
    }));
    let bodyEndBreakpoint = null;
    if (enableCache && req.tail) {
      bodyEndBreakpoint = markAnthropicBodyEndBreakpoint(msgs, 1 + (Array.isArray(req.tail.images) ? req.tail.images.length : 0));
    } else if (enableCache && msgs.length >= 2) {
      const targetMsg = msgs[msgs.length - 2];
      if (targetMsg && Array.isArray(targetMsg.content) && targetMsg.content.length > 0) {
        for (let i = targetMsg.content.length - 1; i >= 0; i--) {
          const blk = targetMsg.content[i];
          if (blk && typeof blk === 'object' && blk.type !== 'thinking' && blk.type !== 'redacted_thinking') {
            targetMsg.content[i] = { ...blk, cache_control: { type: 'ephemeral' } };
            break;
          }
        }
      }
    }

    const eff = normalizeReasoningEffort(prof.reasoningEffort);
    const budgetTokens = (eff && eff !== 'off' && Object.prototype.hasOwnProperty.call(ANTHROPIC_THINKING_BUDGETS, eff))
      ? ANTHROPIC_THINKING_BUDGETS[eff]
      : 0;

    let maxTokens = Number(prof.maxTokens != null ? prof.maxTokens : this.maxTokens) || 4096;
    if (budgetTokens > 0 && maxTokens <= budgetTokens) {
      maxTokens = budgetTokens + Math.max(2048, Math.min(4096, maxTokens));
    }

    const b = {
      model: prof.model || this.model,
      max_tokens: maxTokens,
      temperature: budgetTokens > 0 ? 1 : (prof.temperature != null ? prof.temperature : this.temperature),
      messages: msgs,
      stream: this.stream,
    };
    if (budgetTokens > 0) {
      b.thinking = { type: 'enabled', budget_tokens: budgetTokens };
    } else if (eff === 'off' && isDeepSeekProfile(prof) && !/reasoner|\br1\b/i.test(String(prof.model || ''))) {
      // DeepSeek Anthropic 兼容端点（官方 / Neartoken）默认开启思考，关闭思考需显式传 thinking.disabled。
      b.thinking = { type: 'disabled' };
    }
    if (system) {
      b.system = enableCache
        ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
        : system;
    }
    const ts = toAnthropicTools(canonicalizeTools(tools));
    if (ts.length) {
      if (enableCache) {
        ts[ts.length - 1] = { ...ts[ts.length - 1], cache_control: { type: 'ephemeral' } };
      }
      b.tools = ts;
      b.tool_choice = { type: 'auto' };
    }
    if (req.tail && msgs.length) {
      const lastMsg = msgs[msgs.length - 1];
      const lastLen = Array.isArray(lastMsg.content) ? lastMsg.content.length : 1;
      markRuntimeTail(b, {
        protocol: 'anthropic',
        tailStart: req.tailStart,
        wireIndex: msgs.length - 1,
        prefixBlocks: Array.isArray(msgs.at(-1)?.content)
          ? msgs.at(-1).content.findLastIndex(p => p?.text === req.tail.text) : -1,
        blockIndex: lastLen - 1,
        mode: lastLen > 1 ? 'merged-block' : 'message',
        bodyEndBreakpoint,
        chars: req.tail.chars,
        sections: req.tail.sections.map((s) => s.id),
      });
    }
    return b;
  }

  async #chatAnthropic(messages, tools, onDelta, prof, usageAcc = null) {
    let body = this.body(messages, tools, prof);
    if (usageAcc) {
      const rtMeta = readRuntimeTailMeta(body);
      usageAcc.wireTelemetry = {
        protocol: 'anthropic',
        wirePrefixHash: computeWirePrefixHash('anthropic', body),
        runtimeTailChars: (rtMeta && Number(rtMeta.chars)) || 0,
        runtimeTailSections: (rtMeta && Array.isArray(rtMeta.sections)) ? rtMeta.sections : [],
      };
    }
    const url = this.endpoint(prof);
    const headers = this.headers(prof);
    const send = (b) => requestFetch(usageAcc, url, {
      method: 'POST',
      headers,
      body: JSON.stringify(b),
      ...(prof.signal ? { signal: prof.signal } : {}),
    });

    let resp = await send(body);
    if (!resp.ok && resp.status === 400) {
      const errText = await resp.text().catch(() => '');
      if (prof.promptCache !== false && /cache_control/i.test(errText)) {
        body = this.body(messages, tools, { ...prof, promptCache: false });
        if (usageAcc?.wireTelemetry) usageAcc.wireTelemetry.wirePrefixHash = computeWirePrefixHash('anthropic', body);
        resp = await send(body);
      } else if (body && body.thinking && body.thinking.type === 'disabled' && /thinking/i.test(errText)) {
        const retryBody = { ...body };
        delete retryBody.thinking;
        body = retryBody;
        resp = await send(body);
      } else {
        throw new Error('LLM HTTP 400: ' + providerErrorExcerpt(errText));
      }
    }

    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new Error('LLM HTTP ' + resp.status + ': ' + providerErrorExcerpt(t));
    }

    if (!this.stream) {
      const j = await resp.json();
      this.#recordUsage('anthropic', j && j.usage, usageAcc);
      return fromAnthropicMessage(j, onDelta);
    }

    let text = '';
    let reasoning = '';
    let finishReason = null;
    const blocks = new Map();

    for await (const frame of sseEvents(resp, prof.signal)) {
      const data = frame.data;
      if (!data || data === '[DONE]') continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      const t = frame.event || j.type || '';

      if (t === 'error') {
        const msg = (j.error && j.error.message) || data;
        throw new Error('LLM 流错误：' + providerErrorExcerpt(msg).slice(0, 300));
      }
      if (t === 'message_start') {
        this.#recordUsage('anthropic', (j.message && j.message.usage) || j.usage, usageAcc);
        if (j.message && j.message.stop_reason) finishReason = String(j.message.stop_reason);
        continue;
      }
      if (t === 'message_delta') {
        this.#recordUsage('anthropic', j.usage, usageAcc);
        const sr = (j.delta && j.delta.stop_reason) || j.stop_reason;
        if (sr) finishReason = String(sr);
        continue;
      }
      if (t === 'content_block_start') {
        const b = j.content_block || {};
        const idx = j.index == null ? blocks.size : j.index;
        blocks.set(idx, {
          type: b.type || '',
          id: b.id || '',
          name: b.name || '',
          json: '',
          text: b.text || '',
          thinking: b.thinking || '',
        });
        if (b.type === 'text' && b.text) {
          text += b.text;
          if (onDelta) onDelta({ type: 'text', delta: b.text });
        } else if (b.type === 'thinking' && b.thinking) {
          reasoning += b.thinking;
          if (onDelta) onDelta({ type: 'reasoning', delta: b.thinking });
        }
        continue;
      }
      if (t === 'content_block_delta') {
        const idx = j.index == null ? 0 : j.index;
        const d = j.delta || {};
        let rec = blocks.get(idx);
        // ★ 2026-12-02 P0 修复：部分中转网关会省略 content_block_start 直接发 content_block_delta。
        //   懒初始化当前 block（支持 text_delta / thinking_delta / input_json_delta），绝不静默吞字！
        if (!rec) {
          const inferredType = d.type === 'thinking_delta'
            ? 'thinking'
            : (d.type === 'input_json_delta' ? 'tool_use' : 'text');
          rec = {
            type: inferredType,
            id: d.id || '',
            name: d.name || '',
            json: '',
            text: '',
            thinking: '',
          };
          blocks.set(idx, rec);
        }
        if (d.type === 'text_delta' || (!d.type && typeof d.text === 'string')) {
          const s = d.text || '';
          text += s; rec.text += s;
          if (s && onDelta) onDelta({ type: 'text', delta: s });
        } else if (d.type === 'input_json_delta') {
          if (!rec.type) rec.type = 'tool_use';
          rec.json += d.partial_json || '';
        } else if (d.type === 'thinking_delta') {
          if (!rec.type) rec.type = 'thinking';
          const s = d.thinking || '';
          reasoning += s;
          rec.thinking = (rec.thinking || '') + s;
          if (s && onDelta) onDelta({ type: 'reasoning', delta: s });
        }
        continue;
      }
    }

    const toolCalls = [];
    for (const rec of blocks.values()) {
      if (rec.type !== 'tool_use') continue;
      let args = {};
      try { args = rec.json ? JSON.parse(rec.json) : {}; }
      catch { args = { __raw: rec.json }; }
      toolCalls.push({ id: rec.id || ('toolu_' + Math.random().toString(36).slice(2, 10)), name: rec.name, args });
    }
    return { text, reasoning, toolCalls, finishReason };
  }

  async #chatGemini(messages, tools, onDelta, prof, usageAcc = null) {
    const body = toGeminiRequest(messages, tools, {
      maxTokens: prof.maxTokens,
      temperature: prof.temperature,
      reasoningEffort: prof.reasoningEffort,
      runtimeTail: prof.runtimeTail,
    });
    if (usageAcc) {
      const rtMeta = readRuntimeTailMeta(body);
      usageAcc.wireTelemetry = {
        protocol: 'gemini',
        wirePrefixHash: computeWirePrefixHash('gemini', body),
        runtimeTailChars: (rtMeta && Number(rtMeta.chars)) || 0,
        runtimeTailSections: (rtMeta && Array.isArray(rtMeta.sections)) ? rtMeta.sections : [],
      };
    }
    const resp = await requestFetch(usageAcc, this.endpoint(prof), {
      method: 'POST',
      headers: this.headers(prof),
      body: JSON.stringify(body),
      ...(prof.signal ? { signal: prof.signal } : {}),
    });

    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new Error('LLM HTTP ' + resp.status + ': ' + providerErrorExcerpt(t));
    }

    let text = '';
    let reasoning = '';
    let finishReason = null;
    const toolCalls = [];

    const consumeCandidate = (cand, rootJson) => {
      if (cand && cand.finishReason) {
        finishReason = String(cand.finishReason);
      } else if (rootJson && rootJson.promptFeedback && rootJson.promptFeedback.blockReason) {
        finishReason = String(rootJson.promptFeedback.blockReason);
      }
      const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
      for (const p of parts) {
        if (!p) continue;
        if (typeof p.text === 'string' && p.text) {
          if (p.thought) {
            reasoning += p.text;
            if (onDelta) onDelta({ type: 'reasoning', delta: p.text });
          } else {
            text += p.text;
            if (onDelta) onDelta({ type: 'text', delta: p.text });
          }
        }
        if (p.functionCall && p.functionCall.name) {
          toolCalls.push({
            id: 'gcall_' + Math.random().toString(36).slice(2, 10),
            name: p.functionCall.name,
            args: p.functionCall.args && typeof p.functionCall.args === 'object' ? p.functionCall.args : {},
          });
        }
      }
    };

    if (!this.stream) {
      const j = await resp.json();
      if (j && j.usageMetadata) this.#recordUsage('gemini', j.usageMetadata, usageAcc);
      consumeCandidate(j && j.candidates && j.candidates[0], j);
      return { text, reasoning, toolCalls, finishReason };
    }

    for await (const frame of sseEvents(resp, prof.signal)) {
      const data = frame.data;
      if (!data || data === '[DONE]') continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.error) throw new Error('LLM 流错误：' + providerErrorExcerpt(j.error.message || JSON.stringify(j.error)).slice(0, 300));
      if (j.usageMetadata) this.#recordUsage('gemini', j.usageMetadata, usageAcc);
      if (Array.isArray(j.candidates) && j.candidates[0]) {
        consumeCandidate(j.candidates[0], j);
      } else if (j && j.promptFeedback && j.promptFeedback.blockReason) {
        finishReason = String(j.promptFeedback.blockReason);
      }
    }
    return { text, reasoning, toolCalls, finishReason };
  }

  /**
   * 带退避的重试包装。这几种直接停、不退避重试：
   *   · 换气掐断（HuanqiBreak）；
   *   · 信号已中止 —— 再试也是 fetch 立刻拒绝，只会多等几轮退避、多记几条遥测；
   *   · LLM 未配置 / 未知协议 —— 配置不会在几百毫秒的退避里自己变好；
   *   · 4xx（429 除外）。
   * ★ 最后一次失败后不再白等一轮退避；退避等待中被中止也立刻醒来。
   */
  async chatRetry(messages, tools, onDelta, tries = 3, callOpts, onRetry = null) {
    const signal = callOpts && typeof callOpts === 'object' && callOpts.signal ? callOpts.signal : null;
    let lastErr;
    for (let i = 0; i < tries; i++) {
      const isolated = typeof onRetry === 'function' && typeof onDelta === 'function';
      if (i && isolated) onRetry();
      try {
        if (!isolated) return await this.chat(messages, tools, onDelta, callOpts, i);
        let send = onDelta;
        try {
          return await this.chat(messages, tools, ch => send?.(ch), callOpts, i);
        } finally {
          send = null;
        }
      } catch (e) {
        lastErr = e;
        if (e && (e.__huanqiBreak || (isolated && e.__turnAborted))) break;
        if ((signal && signal.aborted) || (e && e.name === 'AbortError')) break;
        const msg = String(e && e.message);
        if (PREFLIGHT_CONFIG_ERROR_RE.test(msg)) break;
        if (/HTTP 4\d\d/.test(msg) && !/HTTP 429/.test(msg)) break;
        if (i + 1 >= tries) break;
        await sleepUnlessAborted(400 * Math.pow(2, i), signal);
        if (signal && signal.aborted) break;
      }
    }
    throw lastErr;
  }
}

/** 非流式 Anthropic 响应 → 与流式同一个返回形状 */
export function fromAnthropicMessage(j, onDelta) {
  let text = '';
  let reasoning = '';
  const finishReason = j && j.stop_reason ? String(j.stop_reason) : null;
  const toolCalls = [];
  for (const b of ((j && j.content) || [])) {
    if (!b) continue;
    if (b.type === 'text') {
      text += b.text || '';
      if (b.text && onDelta) onDelta({ type: 'text', delta: b.text });
    } else if (b.type === 'thinking') {
      reasoning += b.thinking || '';
      if (b.thinking && onDelta) onDelta({ type: 'reasoning', delta: b.thinking });
    } else if (b.type === 'tool_use') {
      toolCalls.push({ id: b.id, name: b.name, args: b.input || {} });
    }
  }
  return { text, reasoning, toolCalls, finishReason };
}
