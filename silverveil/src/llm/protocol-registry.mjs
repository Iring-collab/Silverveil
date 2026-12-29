// On-Demand Single-File Frontier Protocol Adapter Registry
// Manages pluggable protocol adapters beyond built-in openai / anthropic / gemini.

import { DEFAULT_BASE } from './providers.mjs';
import { openaiResponsesAdapter } from './adapters/openai-responses.mjs';

const BUILTIN_PROTOCOLS = Object.freeze([
  Object.freeze({
    name: 'openai',
    label: 'OpenAI Chat Completions',
    defaultBaseUrl: DEFAULT_BASE.openai,
    defaultAuthStyle: 'bearer',
    builtin: true,
  }),
  Object.freeze({
    name: 'anthropic',
    label: 'Anthropic Messages',
    defaultBaseUrl: DEFAULT_BASE.anthropic,
    defaultAuthStyle: 'x-api-key',
    builtin: true,
  }),
  Object.freeze({
    name: 'gemini',
    label: 'Google Gemini',
    defaultBaseUrl: DEFAULT_BASE.gemini,
    defaultAuthStyle: 'x-goog-api-key',
    builtin: true,
  }),
]);

const BUILTIN_NAMES = new Set(BUILTIN_PROTOCOLS.map((p) => p.name));
const customAdapters = new Map();

function normalizeName(name) {
  return String(name == null ? '' : name).trim().toLowerCase();
}

/**
 * Register a single-file protocol adapter beyond the 3 core built-ins.
 */
export function registerProtocolAdapter(name, adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('Protocol adapter must be an object');
  }
  const key = normalizeName(name || adapter.name);
  if (!key || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key)) {
    throw new Error('Invalid protocol adapter name: ' + String(name || ''));
  }
  if (BUILTIN_NAMES.has(key)) {
    throw new Error('Cannot override built-in protocol: ' + key);
  }
  if (typeof adapter.chatStream !== 'function') {
    throw new Error('Protocol adapter "' + key + '" must implement chatStream()');
  }
  const entry = Object.freeze({
    name: key,
    label: String(adapter.label || key),
    defaultBaseUrl: String(adapter.defaultBaseUrl || ''),
    defaultAuthStyle: String(adapter.defaultAuthStyle || 'bearer').trim().toLowerCase() || 'bearer',
    normalizeBaseUrl: typeof adapter.normalizeBaseUrl === 'function' ? adapter.normalizeBaseUrl : null,
    endpoint: typeof adapter.endpoint === 'function' ? adapter.endpoint : null,
    headers: typeof adapter.headers === 'function' ? adapter.headers : null,
    chatStream: adapter.chatStream,
  });
  customAdapters.set(key, entry);
  return entry;
}

/**
 * Lookup a registered custom/optional protocol adapter by name.
 */
export function getProtocolAdapter(name) {
  const key = normalizeName(name);
  if (!key) return null;
  return customAdapters.get(key) || null;
}

/**
 * Check whether a protocol name is registered as a custom/optional adapter.
 */
export function hasProtocolAdapter(name) {
  const key = normalizeName(name);
  return key ? customAdapters.has(key) : false;
}

/**
 * List metadata for all built-in + registered protocol adapters (no functions/secrets).
 */
export function listProtocolAdapters() {
  const out = BUILTIN_PROTOCOLS.map((b) => ({ ...b }));
  for (const a of customAdapters.values()) {
    out.push({
      name: a.name,
      label: a.label,
      defaultBaseUrl: a.defaultBaseUrl,
      defaultAuthStyle: a.defaultAuthStyle,
      builtin: false,
    });
  }
  return out;
}

// Auto-register optional built-in single-file adapter
registerProtocolAdapter('openai-responses', openaiResponsesAdapter);
