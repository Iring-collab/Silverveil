function compareLex(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

/**
 * 递归规范化任意 JSON 值：对象所有 key 按严格字典序排列，数组保持元素顺序。
 * 保证同一逻辑结构跨轮、跨重启、跨进程 JSON.stringify 100% 逐字节一致。
 */
export function canonicalizeJsonValue(val) {
  if (val === null || val === undefined) return val;
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => canonicalizeJsonValue(item));
  }
  const keys = Object.keys(val).sort(compareLex);
  const out = {};
  for (const k of keys) {
    const v = val[k];
    if (v === undefined) continue;
    out[k] = canonicalizeJsonValue(v);
  }
  return out;
}

/**
 * 规范化工具定义数组：按工具名字典序排列，并递归按字母序规范化 JSON schema 全部 key。
 * 根除工具注册顺序或对象键插入顺序漂移导致的 KV Cache 前缀失配。
 */
export function canonicalizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const normalized = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const name = String((t.function && t.function.name) || t.name || '');
    normalized.push({ name, spec: canonicalizeJsonValue(t) });
  }
  normalized.sort((a, b) => compareLex(a.name, b.name));
  return normalized.map((x) => x.spec);
}
