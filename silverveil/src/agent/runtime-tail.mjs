// src/agent/runtime-tail.mjs —— 上传报文「包尾」构建器（Harness 包尾改造 + P1-115 2帧瞬态图片滑窗）
//
// ★ 一次请求 = 正文 + 包尾，两段严格分开：
//   · 正文（在前）：静态系统提示（① 人设 ② 规则与工具说明 ③ 慢变索引）+ 规范排序的 tools[]
//     + 已落盘的对话历史（用户消息、助手回复、工具调用与结果）。
//     跨请求逐字节稳定、只追加 —— 这是前缀缓存能命中的全部前提。
//   · 包尾（在最后）：所有「只对这一次请求有意义、下一次会重新生成」的临时注入 ——
//     时间与运行态、记忆召回（ECHO / HMM 线索 / _hmmChain 回执）、问答状态、
//     步数与执行策略提醒、插话纠偏提示、换气重开提示、本轮背景素材、瞬态工具截图滑窗（<=2帧）……

export const RUNTIME_TAIL_OPEN = '<runtime_tail>';
export const RUNTIME_TAIL_CLOSE = '</runtime_tail>';
export const RUNTIME_TAIL_PREAMBLE =
  '以下是本次请求的运行时附注（时间与状态、记忆召回、提醒等）：只对这一次请求有效，'
  + '不是对话正文，不会写入历史，下一次请求会重新生成。';

export const RUNTIME_TAIL_META = Symbol.for('agent-soul.runtimeTail');
export const MAX_RUNTIME_TAIL_IMAGES = 2;

function cleanText(v) {
  return String(v == null ? '' : v).trim();
}

function sanitizeTailImage(im) {
  if (!im || typeof im !== 'object') return null;
  if (im.type === 'image_url' && im.image_url) {
    const u = typeof im.image_url === 'string' ? im.image_url : String(im.image_url.url || '');
    if (u) return Object.freeze({ type: 'image_url', image_url: Object.freeze({ url: u }) });
  }
  if (im.type === 'image' && im.data) {
    return Object.freeze({
      type: 'image',
      mediaType: String(im.mediaType || im.mimeType || 'image/webp'),
      data: String(im.data),
    });
  }
  return null;
}

const ENVELOPE_MARK_RE = /<\s*(\/?)\s*runtime_tail\s*>/gi;
function neutralizeEnvelope(s) {
  return s.replace(ENVELOPE_MARK_RE, (_m, slash) => '＜' + slash + 'runtime_tail＞');
}

export function normalizeTailSections(sections) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(sections) ? sections : []) {
    if (!raw) continue;
    const item = typeof raw === 'string' ? { id: 'note', text: raw } : raw;
    if (typeof item !== 'object') continue;
    const imgs = Array.isArray(item.images)
      ? item.images.map(sanitizeTailImage).filter(Boolean)
      : [];
    const rawText = cleanText(item.text) || (imgs.length ? '（附带运行时屏幕画面）' : '');
    const text = neutralizeEnvelope(rawText);
    if (!text) continue;
    const id = cleanText(item.id) || ('section-' + out.length);
    const title = neutralizeEnvelope(cleanText(item.title));
    const key = id + '\u0000' + title + '\u0000' + text + (imgs.length ? '\u0000img:' + imgs.length : '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(imgs.length ? { id, title, text, images: imgs } : { id, title, text });
  }
  return out;
}

export function renderTailSection(section) {
  if (!section) return '';
  return section.title ? '===== ' + section.title + ' =====\n' + section.text : section.text;
}

export function buildRuntimeTail(sections) {
  const list = normalizeTailSections(sections);
  if (!list.length) return null;
  const rendered = list.map(renderTailSection);
  const text = RUNTIME_TAIL_OPEN + '\n' + RUNTIME_TAIL_PREAMBLE + '\n\n' + rendered.join('\n\n') + '\n' + RUNTIME_TAIL_CLOSE;
  const allImgs = [];
  for (const s of list) {
    if (Array.isArray(s.images)) {
      for (const im of s.images) allImgs.push(im);
    }
  }
  const cappedImgs = allImgs.length > MAX_RUNTIME_TAIL_IMAGES
    ? allImgs.slice(allImgs.length - MAX_RUNTIME_TAIL_IMAGES)
    : allImgs;
  return Object.freeze({
    kind: 'runtime-tail',
    text,
    chars: text.length,
    sections: Object.freeze(list.map((s, i) => Object.freeze({ id: s.id, chars: rendered[i].length }))),
    ...(cappedImgs.length ? { images: Object.freeze(cappedImgs) } : {}),
  });
}

export function resolveRuntimeTail(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return buildRuntimeTail(raw);
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (s.startsWith(RUNTIME_TAIL_OPEN) && s.endsWith(RUNTIME_TAIL_CLOSE)) {
      return Object.freeze({ kind: 'runtime-tail', text: s, chars: s.length, sections: Object.freeze([]) });
    }
    return buildRuntimeTail([{ id: 'note', text: s }]);
  }
  if (typeof raw === 'object' && typeof raw.text === 'string' && raw.text.trim()) {
    if (raw.kind === 'runtime-tail' && Array.isArray(raw.sections) && Number.isFinite(raw.chars)) return raw;
    const imgs = Array.isArray(raw.images) ? raw.images : undefined;
    return buildRuntimeTail([{ id: 'note', text: raw.text, ...(imgs ? { images: imgs } : {}) }]);
  }
  return null;
}

export function attachRuntimeTail(bodyMessages, tail) {
  const body = Array.isArray(bodyMessages) ? bodyMessages : [];
  const t = resolveRuntimeTail(tail);
  if (!t) return { messages: body, tailStart: -1, tail: null };
  const hasImgs = Array.isArray(t.images) && t.images.length > 0;
  const content = hasImgs ? [{ type: 'text', text: t.text }, ...t.images] : t.text;
  return {
    messages: [...body, { role: 'user', content }],
    tailStart: body.length,
    tail: t,
  };
}

export function cutRuntimeTail(messages, tailStart) {
  const list = Array.isArray(messages) ? messages : [];
  const n = Number(tailStart);
  if (!Number.isInteger(n) || n < 0 || n > list.length) return list.slice();
  return list.slice(0, n);
}

export function markRuntimeTail(target, meta) {
  if (!target || typeof target !== 'object' || !meta) return target;
  try {
    Object.defineProperty(target, RUNTIME_TAIL_META, {
      value: Object.freeze({ ...meta }),
      enumerable: false,
      configurable: true,
    });
  } catch { /* ignore */ }
  return target;
}

export function readRuntimeTailMeta(target) {
  return (target && typeof target === 'object' && target[RUNTIME_TAIL_META]) || null;
}

export function hasRuntimeTailResidue(value, depth = 0) {
  if (value == null || depth > 12) return false;
  if (typeof value === 'string') {
    return value.includes(RUNTIME_TAIL_OPEN) || value.includes(RUNTIME_TAIL_CLOSE) || value.includes(RUNTIME_TAIL_PREAMBLE);
  }
  if (Array.isArray(value)) return value.some((v) => hasRuntimeTailResidue(v, depth + 1));
  if (typeof value === 'object') {
    for (const v of Object.values(value)) {
      if (hasRuntimeTailResidue(v, depth + 1)) return true;
    }
  }
  return false;
}

export default {
  RUNTIME_TAIL_OPEN,
  RUNTIME_TAIL_CLOSE,
  RUNTIME_TAIL_PREAMBLE,
  RUNTIME_TAIL_META,
  MAX_RUNTIME_TAIL_IMAGES,
  normalizeTailSections,
  renderTailSection,
  buildRuntimeTail,
  resolveRuntimeTail,
  attachRuntimeTail,
  cutRuntimeTail,
  markRuntimeTail,
  readRuntimeTailMeta,
  hasRuntimeTailResidue,
};
