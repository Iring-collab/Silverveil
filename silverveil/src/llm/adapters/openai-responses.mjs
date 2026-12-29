// Single-file frontier protocol adapter: OpenAI Responses API (POST <base>/responses)
// Pure native fetch + SSE parser, zero third-party dependencies.

import { normalizeReasoningEffort } from '../providers.mjs';
import { canonicalizeTools } from '../tool-canonical.mjs';
import { attachRuntimeTail } from '../../agent/runtime-tail.mjs';

export const DEFAULT_RESPONSES_BASE = 'https://api.openai.com/v1';

export function normalizeResponsesBaseUrl(baseUrl) {
  let s = String(baseUrl == null ? '' : baseUrl).trim();
  if (!s) return DEFAULT_RESPONSES_BASE;
  s = s.replace(/\/+$/, '');
  s = s.replace(/\/responses$/i, '');
  return s.replace(/\/+$/, '') || DEFAULT_RESPONSES_BASE;
}

function splitDataUrl(url) {
  const m = String(url || '').match(/^data:([^;]+);base64,(.+)$/i);
  return m ? { mediaType: m[1], data: m[2] } : null;
}

function resolveImageUrl(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'image') {
    const data = String(block.data || block.base64 || '').trim();
    if (!data) return '';
    const mediaType = String(block.mediaType || block.mimeType || 'image/png');
    return `data:${mediaType};base64,${data}`;
  }
  if (block.type === 'image_url') {
    const u = typeof block.image_url === 'string'
      ? block.image_url
      : (block.image_url && block.image_url.url) || '';
    const d = splitDataUrl(u);
    if (d) return `data:${d.mediaType};base64,${d.data}`;
    return u;
  }
  return '';
}

/**
 * Convert OpenAI chat messages into OpenAI Responses API { instructions, input }.
 */
export function toResponsesInput(messages, runtimeTail = null) {
  const composed = runtimeTail ? attachRuntimeTail(messages || [], runtimeTail) : { messages: messages || [] };
  const sysParts = [];
  const input = [];

  for (const m of composed.messages) {
    if (!m) continue;
    if (m.role === 'system') {
      const s = Array.isArray(m.content)
        ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : String(m.content || '');
      if (s) sysParts.push(s);
      continue;
    }

    if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id || m.call_id || '',
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content == null ? '' : m.content),
      });
      continue;
    }

    if (m.role === 'assistant') {
      const text = Array.isArray(m.content)
        ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : (typeof m.content === 'string' ? m.content : '');
      if (text) {
        input.push({ role: 'assistant', content: text });
      }
      for (const tc of (Array.isArray(m.tool_calls) ? m.tool_calls : [])) {
        const fn = tc && tc.function ? tc.function : tc;
        if (!fn || !fn.name) continue;
        const callId = tc.id || tc.call_id || ('call_' + Math.random().toString(36).slice(2, 10));
        const args = typeof fn.arguments === 'string'
          ? fn.arguments
          : JSON.stringify(fn.arguments || tc.args || {});
        input.push({
          type: 'function_call',
          call_id: callId,
          name: fn.name,
          arguments: args,
        });
      }
      continue;
    }

    if (Array.isArray(m.content)) {
      const parts = [];
      for (const b of m.content) {
        if (!b) continue;
        if (b.type === 'text' && b.text != null) {
          parts.push({ type: 'input_text', text: String(b.text) });
        } else if (b.type === 'image' || b.type === 'image_url') {
          const url = resolveImageUrl(b);
          if (url) parts.push({ type: 'input_image', image_url: url });
        }
      }
      if (parts.length === 1 && parts[0].type === 'input_text') {
        input.push({ role: 'user', content: parts[0].text });
      } else if (parts.length > 0) {
        input.push({ role: 'user', content: parts });
      }
      continue;
    }

    input.push({ role: 'user', content: String(m.content == null ? '' : m.content) });
  }

  return {
    instructions: sysParts.join('\n\n'),
    input,
  };
}

/**
 * Convert canonical/OpenAI tools into Responses API function tool schema.
 */
export function toResponsesTools(tools) {
  const out = [];
  for (const t of canonicalizeTools(tools)) {
    if (!t) continue;
    const fn = t.function || t;
    if (!fn.name) continue;
    out.push({
      type: 'function',
      name: fn.name,
      description: fn.description || '',
      parameters: fn.parameters || fn.input_schema || { type: 'object', properties: {} },
    });
  }
  return out;
}

export function buildResponsesBody({ profile = {}, messages = [], tools = [], stream = true } = {}) {
  const { instructions, input } = toResponsesInput(messages, profile.runtimeTail || null);
  const body = {
    model: profile.model || 'gpt-5.2',
    input,
    stream: stream !== false,
  };
  if (instructions) body.instructions = instructions;
  if (profile.maxTokens != null && Number.isFinite(Number(profile.maxTokens))) {
    body.max_output_tokens = Number(profile.maxTokens);
  }
  if (profile.temperature != null && Number.isFinite(Number(profile.temperature))) {
    body.temperature = Number(profile.temperature);
  }
  const eff = normalizeReasoningEffort(profile.reasoningEffort);
  if (eff && eff !== 'off') {
    body.reasoning = { effort: eff === 'max' ? 'high' : eff, summary: 'auto' };
  }
  if (profile.promptCache !== false && profile.promptCacheKey) {
    body.prompt_cache_key = String(profile.promptCacheKey).slice(0, 128);
  }
  const respTools = toResponsesTools(tools);
  if (respTools.length) {
    body.tools = respTools;
    body.tool_choice = 'auto';
  }
  return body;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (...vals) => { for (const v of vals) if (Number.isFinite(v)) return v; return null; };
  const inputTokens = pick(raw.input_tokens, raw.prompt_tokens, raw.inputTokens);
  const outputTokens = pick(raw.output_tokens, raw.completion_tokens, raw.outputTokens);
  const cacheReadTokens = pick(
    raw.input_tokens_details && raw.input_tokens_details.cached_tokens,
    raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens,
    raw.cache_read_input_tokens,
    raw.cacheReadTokens,
  ) || 0;
  const totalTokens = pick(
    raw.total_tokens,
    raw.totalTokens,
    inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null,
  );
  if (inputTokens == null && outputTokens == null && totalTokens == null) return null;
  const cacheMissTokens = inputTokens != null ? Math.max(0, inputTokens - cacheReadTokens) : null;
  const cacheHitRatio = (inputTokens != null && inputTokens > 0)
    ? Math.max(0, Math.min(1, Number((cacheReadTokens / inputTokens).toFixed(6))))
    : 0;
  return {
    protocol: 'openai-responses',
    inputTokens,
    outputTokens,
    promptTokens: inputTokens,
    completionTokens: outputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    cacheMissTokens,
    cacheHitRatio,
    totalTokens,
  };
}

function buildHeaders(profile = {}) {
  const style = String(profile.authStyle || 'bearer').toLowerCase();
  const h = { 'Content-Type': 'application/json' };
  if (style === 'x-api-key') {
    h['x-api-key'] = profile.apiKey || '';
  } else if (style === 'both') {
    h['Authorization'] = 'Bearer ' + (profile.apiKey || '');
    h['x-api-key'] = profile.apiKey || '';
  } else {
    h['Authorization'] = 'Bearer ' + (profile.apiKey || '');
  }
  return h;
}

async function* readSseFrames(resp) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ev = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') { ev = ''; continue; }
      if (line.startsWith('event:')) { ev = line.slice(6).trim(); continue; }
      if (line.startsWith('data:')) { yield { event: ev, data: line.slice(5).trim() }; }
    }
  }
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return { __raw: String(raw) }; }
}

function extractFromCompletedOutput(output, state, onDelta) {
  if (!Array.isArray(output)) return;
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && Array.isArray(item.content) && !state.text) {
      for (const blk of item.content) {
        if (blk && (blk.type === 'output_text' || blk.type === 'text') && blk.text) {
          state.text += blk.text;
          if (onDelta) onDelta({ type: 'text', delta: blk.text });
        }
      }
    } else if (item.type === 'reasoning' && Array.isArray(item.summary) && !state.reasoning) {
      for (const s of item.summary) {
        if (s && s.text) {
          state.reasoning += s.text;
          if (onDelta) onDelta({ type: 'reasoning', delta: s.text });
        }
      }
    } else if (item.type === 'function_call' && item.name) {
      const key = item.id || item.call_id;
      if (!state.callByKey.has(key)) {
        const rec = {
          id: item.call_id || item.id || '',
          name: item.name,
          args: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
        };
        state.calls.push(rec);
        if (key) state.callByKey.set(key, rec);
      }
    }
  }
}

export const openaiResponsesAdapter = {
  name: 'openai-responses',
  label: 'OpenAI Responses API',
  defaultBaseUrl: DEFAULT_RESPONSES_BASE,
  defaultAuthStyle: 'bearer',
  normalizeBaseUrl: normalizeResponsesBaseUrl,
  endpoint(profile = {}) {
    return normalizeResponsesBaseUrl(profile.baseUrl) + '/responses';
  },
  headers(profile = {}) {
    return buildHeaders(profile);
  },
  async chatStream({ profile = {}, messages = [], tools = [], onDelta, signal, fetchImpl = globalThis.fetch, stream = true, observeUsage = null } = {}) {
    // Synchronous, request-local observation only. Do not retain raw usage in results.
    const noteUsage = raw => {
      if (raw && typeof raw === 'object' && typeof observeUsage === 'function') {
        try { observeUsage(raw); } catch { /* A failed observer cannot change the response. */ }
      }
    };
    const url = normalizeResponsesBaseUrl(profile.baseUrl) + '/responses';
    const headers = buildHeaders(profile);
    const body = buildResponsesBody({ profile, messages, tools, stream });
    const sig = signal || profile.signal || null;

    const resp = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...(sig ? { signal: sig } : {}),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error('LLM HTTP ' + resp.status + ': ' + errText.slice(0, 500));
    }

    const ctype = (resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-type') : '') || '';
    const state = { text: '', reasoning: '', calls: [], callByKey: new Map(), usage: null, finishReason: null };

    if (stream === false || ctype.includes('application/json')) {
      const j = await resp.json();
      noteUsage(j && j.usage);
      state.usage = normalizeUsage(j && j.usage);
      state.finishReason = (j && j.status) || 'completed';
      if (j && typeof j.output_text === 'string' && j.output_text) {
        state.text = j.output_text;
        if (onDelta) onDelta({ type: 'text', delta: state.text });
      }
      extractFromCompletedOutput(j && j.output, state, onDelta);
      const toolCalls = state.calls.map((c) => ({
        id: c.id || ('call_' + Math.random().toString(36).slice(2, 10)),
        name: c.name,
        args: parseArgs(c.args),
      }));
      return {
        text: state.text,
        reasoning: state.reasoning,
        toolCalls,
        usage: state.usage,
        finishReason: state.finishReason || (toolCalls.length ? 'tool_calls' : 'completed'),
      };
    }

    const getOrCreateCall = (itemId, outputIndex, seed = {}) => {
      let rec = (itemId && state.callByKey.get(itemId))
        || (typeof outputIndex === 'number' && state.calls[outputIndex]);
      if (!rec) {
        rec = {
          id: seed.callId || itemId || '',
          name: seed.name || '',
          args: seed.args || '',
        };
        if (typeof outputIndex === 'number') state.calls[outputIndex] = rec;
        else state.calls.push(rec);
        if (itemId) state.callByKey.set(itemId, rec);
      }
      return rec;
    };

    for await (const frame of readSseFrames(resp)) {
      const data = frame.data;
      if (!data || data === '[DONE]') continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      const evType = j.type || frame.event || '';

      if (evType === 'error' || evType === 'response.failed') {
        const errMsg = (j.error && j.error.message)
          || (j.response && j.response.error && j.response.error.message)
          || data;
        throw new Error('LLM 流错误：' + String(errMsg).slice(0, 300));
      }

      if (evType === 'response.output_text.delta') {
        const delta = typeof j.delta === 'string' ? j.delta : '';
        if (delta) {
          state.text += delta;
          if (onDelta) onDelta({ type: 'text', delta });
        }
        continue;
      }

      if (
        evType === 'response.reasoning_summary_text.delta'
        || evType === 'response.reasoning_text.delta'
        || evType === 'response.reasoning.delta'
      ) {
        const delta = typeof j.delta === 'string' ? j.delta : '';
        if (delta) {
          state.reasoning += delta;
          if (onDelta) onDelta({ type: 'reasoning', delta });
        }
        continue;
      }

      if (evType === 'response.output_item.added' && j.item && j.item.type === 'function_call') {
        const rec = getOrCreateCall(j.item.id || j.item.call_id, j.output_index, {
          callId: j.item.call_id || j.item.id || '',
          name: j.item.name || '',
          args: typeof j.item.arguments === 'string' ? j.item.arguments : '',
        });
        if (j.item.call_id) rec.id = j.item.call_id;
        if (j.item.name) rec.name = j.item.name;
        continue;
      }

      if (evType === 'response.function_call_arguments.delta') {
        const rec = getOrCreateCall(j.item_id || j.call_id, j.output_index, {
          callId: j.call_id || j.item_id || '',
          name: j.name || '',
        });
        if (typeof j.delta === 'string') rec.args += j.delta;
        continue;
      }

      if (evType === 'response.function_call_arguments.done') {
        const rec = getOrCreateCall(j.item_id || j.call_id, j.output_index, {
          callId: j.call_id || j.item_id || '',
          name: j.name || '',
        });
        if (j.name && !rec.name) rec.name = j.name;
        if (typeof j.arguments === 'string' && !rec.args) rec.args = j.arguments;
        continue;
      }

      if (evType === 'response.output_item.done' && j.item && j.item.type === 'function_call') {
        const rec = getOrCreateCall(j.item.id || j.item.call_id, j.output_index, {
          callId: j.item.call_id || j.item.id || '',
          name: j.item.name || '',
        });
        if (j.item.call_id) rec.id = j.item.call_id;
        if (j.item.name && !rec.name) rec.name = j.item.name;
        if (typeof j.item.arguments === 'string' && !rec.args) rec.args = j.item.arguments;
        continue;
      }

      if (evType === 'response.completed' || evType === 'response.done' || evType === 'response.incomplete') {
        const resObj = j.response || j;
        if (resObj.status) state.finishReason = resObj.status;
        else if (resObj.incomplete_details && resObj.incomplete_details.reason) {
          state.finishReason = resObj.incomplete_details.reason;
        }
        const rawUsage = resObj.usage || j.usage;
        noteUsage(rawUsage);
        if (rawUsage) state.usage = normalizeUsage(rawUsage);
        if (Array.isArray(resObj.output)) {
          extractFromCompletedOutput(resObj.output, state, onDelta);
        }
        continue;
      }

      if (j.usage) noteUsage(j.usage);
      if (j.usage && !state.usage) {
        state.usage = normalizeUsage(j.usage);
      }
    }

    const toolCalls = state.calls.filter(Boolean).map((c) => ({
      id: c.id || ('call_' + Math.random().toString(36).slice(2, 10)),
      name: c.name,
      args: parseArgs(c.args),
    }));

    return {
      text: state.text,
      reasoning: state.reasoning,
      toolCalls,
      usage: state.usage,
      finishReason: state.finishReason || (toolCalls.length ? 'tool_calls' : 'completed'),
    };
  },
};
