// ★ 2026-12-02：本机免 key 端点（PR #37 M7A）。
//   判断依据看实际地址：
//     · 回环地址（localhost / 127.x / ::1）一律允许免 key；
//     · 内置本地供应商（ollama / lmstudio / vllm / local）在 OpenAI 兼容协议下也放行局域网私网地址。
const KEYLESS_PROVIDER_IDS = new Set(['ollama', 'lmstudio', 'lm-studio', 'vllm', 'local']);
const isLoopbackHostname = (h) => h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);

function isPrivateHostname(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h) || /\.local$/.test(h);
}

export function isKeylessProfile(p) {
  if (!p || !p.baseUrl) return false;
  let host;
  try { host = new URL(String(p.baseUrl)).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return false; }
  if (isLoopbackHostname(host)) return true;
  const id = String(p.id || p.provider || '').trim().toLowerCase();
  const proto = String(p.protocol || 'openai').trim().toLowerCase();
  return KEYLESS_PROVIDER_IDS.has(id) && proto === 'openai' && isPrivateHostname(host);
}
