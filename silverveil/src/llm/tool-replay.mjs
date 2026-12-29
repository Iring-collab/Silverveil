// SILVERLINE / StallGuard. A replay belongs only to this one prepared request.
// Keep it outside ordinary messages, prompts, logs, and protocol fallbacks.
const requests = new WeakMap()
const route = p => (p?.id || p?.provider) === 'workbuddy' && p.protocol === 'openai'
  && /^(cn|global):deepseek-v4\.1-flash$/.test(p.model)
  && ['high','low','max'].includes(p.reasoningEffort)

export function bindToolReplay(prepared, profile, turnId, enabledRoutes = '') {
  const {messages, frames, totalTokens, budgetTokens} = prepared
  requests.delete(messages)
  if (!turnId || !route(profile) || !enabledRoutes.split(',').includes(profile.model.split(':')[0])) return 0
  if (!Array.isArray(messages) || !Array.isArray(frames) || !Number.isFinite(totalTokens) || !Number.isFinite(budgetTokens)) return 0
  const batches = []
  let pending = null
  let chars = 0
  const seen = new Set(), duplicate = new Set()
  for (const f of frames) {
    if (f.type === 'tool_call') {
      if (seen.has(f.callId)) duplicate.add(f.callId)
      seen.add(f.callId)
    }
    if (['user','summary','system'].includes(f.type)) {
      batches.length = 0
      pending = null
      continue
    }
    if (f.type === 'assistant') {
      pending = null
      if (f.turnId !== turnId || f.provider !== 'workbuddy' || f.model_id !== profile.model ||
          f.protocol !== 'openai' || f.reasoningRedacted || f.fence_attribution ||
          f.identity_doubt || f.bystander_shield || f.isTransitionNote ||
          f.model_evidence?.basis !== 'sv_direct_profile') {
        batches.length = 0
        continue
      }
      if (typeof f.reasoning === 'string' && f.reasoning && f.reasoningChars === f.reasoning.length) {
        pending = {text:f.reasoning, ids:[], names:[], completed:new Set()}
        batches.push(pending)
      }
    } else if (pending && f.type === 'tool_call') {
      // A serial barrier split the assistant batch. Do not replay a partial proposal.
      if (pending.completed.size) {
        batches.pop()
        pending = null
        continue
      }
      pending.ids.push(f.callId)
      pending.names.push(f.name)
    } else if (pending && f.type === 'tool_result') {
      pending.completed.add(f.callId)
    }
  }
  const selected = new Map()
  // Charge both possible WB fields. Bound expansion even on a large context.
  let room = Math.min(16384, Math.floor((budgetTokens - totalTokens) / 2))
  for (const b of batches.reverse()) {
    if (!b.ids.length || b.ids.some(id => !id || duplicate.has(id) || !b.completed.has(id))) continue
    if (!messages.some(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === b.ids[0])) continue
    const cost = Math.ceil(Buffer.byteLength(b.text,'utf8') / 2) + 8
    if (room < cost) break
    room -= cost
    chars += b.text.length
    selected.set(b.ids[0], b)
  }
  if (chars) requests.set(messages, {model:profile.model, selected})
  return chars
}

export function applyToolReplay(messages, body, profile) {
  const plan = requests.get(messages)
  if (!plan || !route(profile) || profile.model !== plan.model || body.model !== plan.model ||
      !body.tools?.length || !['low','high','max'].includes(body.reasoning_effort)) return 0
  let count = 0
  for (let i=0; i<body.messages.length; i++) {
    const m = body.messages[i]
    const calls = m.tool_calls
    if (m.role !== 'assistant' || !calls?.length) continue
    const batch = plan.selected.get(calls[0].id)
    if (!batch || calls.length !== batch.ids.length ||
        calls.some((c,j) => c.id !== batch.ids[j] || c.function?.name !== batch.names[j])) continue
    const results = body.messages.slice(i+1,i+1+calls.length)
    if (!batch.ids.every(id => results.some(r => r.role === 'tool' && r.tool_call_id === id))) continue
    body.messages[i] = {...m, reasoning_content:batch.text}
    count++
  }
  return count
}
