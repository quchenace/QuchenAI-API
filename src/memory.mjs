/**
 * 对话记忆层：让「换模型」不等于「失忆」。
 *
 * 两个机制：
 *  1. 历史归一化 sanitizeMessages —— 把上一个模型的私有字段全部剥掉，
 *     使任意模型都能读懂同一段历史（否则换源时上游会拒收或读岔）。
 *  2. 会话粘性 sticky —— 同一段对话尽量绑在同一个模型上，只在它不可用时才换，
 *     换完立刻重绑，避免一句话换一个模型导致风格和记忆断裂。
 */
import { createHash } from 'node:crypto'

/** 上游私有、跨模型不兼容的字段。转给别的模型前必须剥掉。 */
const VENDOR_FIELDS = [
  'reasoning_content', 'reasoning', 'reasoning_details', 'thinking', 'signature',
  'cache_control', 'provider_metadata', 'annotations', 'refusal', 'audio', 'function_call',
  'x_groq', 'matched_stop', 'prompt_filter_results',
]

function stripVendor(obj) {
  if (!obj || typeof obj !== 'object') return obj
  const out = Array.isArray(obj) ? [] : {}
  for (const [k, v] of Object.entries(obj)) {
    if (VENDOR_FIELDS.includes(k)) continue
    out[k] = Array.isArray(v) ? v.map(stripVendor) : (v && typeof v === 'object' ? stripVendor(v) : v)
  }
  return out
}

/** 只保留 OpenAI 允许的 content part（text / image_url / input_audio）。 */
function normalizeContent(content) {
  if (typeof content === 'string' || content == null) return content ?? ''
  if (!Array.isArray(content)) return String(content)
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text') parts.push({ type: 'text', text: String(part.text ?? '') })
    else if (part.type === 'image_url' && part.image_url?.url) parts.push({ type: 'image_url', image_url: { url: part.image_url.url } })
    else if (part.type === 'input_audio' && part.input_audio) parts.push({ type: 'input_audio', input_audio: part.input_audio })
    // 其余（thinking/redacted/reasoning block）直接丢弃：跨模型无意义
  }
  if (parts.length === 0) return ''
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text
  return parts
}

/** tool_calls 只保留标准形态。 */
function normalizeToolCalls(calls) {
  if (!Array.isArray(calls)) return undefined
  const out = []
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue
    const fn = call.function ?? {}
    if (typeof fn.name !== 'string' || !fn.name) continue
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
    out.push({ id: String(call.id ?? `call_${out.length}`), type: 'function', function: { name: fn.name, arguments: args } })
  }
  return out.length ? out : undefined
}

/**
 * 把一段历史洗成「任何模型都读得懂」的标准 OpenAI messages。
 * @param {Array} messages 客户端传来的历史（可能带着上一个模型的私有字段）
 * @returns {Array} 归一化后的历史（新对象，不改原数组）
 */
export function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return []
  const out = []
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const role = raw.role === 'assistant' || raw.role === 'system' || raw.role === 'tool' ? raw.role : 'user'
    const msg = { role }
    if (role === 'tool') {
      if (typeof raw.tool_call_id !== 'string' || !raw.tool_call_id) continue
      msg.tool_call_id = raw.tool_call_id
      msg.content = typeof raw.content === 'string' ? raw.content : normalizeContent(raw.content)
      out.push(msg)
      continue
    }
    const content = normalizeContent(raw.content)
    const calls = role === 'assistant' ? normalizeToolCalls(raw.tool_calls) : undefined
    // 空 assistant 且无 tool_calls → 会污染上下文，丢掉
    if (role === 'assistant' && content === '' && !calls) continue
    if (role === 'system' && content === '') continue
    msg.content = content
    if (calls) msg.tool_calls = calls
    if (raw.name && typeof raw.name === 'string' && role === 'tool') msg.name = raw.name
    out.push(msg)
  }
  return out
}

/** 让历史以 user 开头、以 user 结尾（部分上游对此敏感）。 */
export function shapeHistory(messages) {
  const out = messages.slice()
  // 去掉尾部连续的非 user 消息（assistant 末尾会被某些上游判空回复）
  while (out.length && out[out.length - 1].role !== 'user') out.pop()
  if (out.length === 0) return messages
  return out
}

/** 估算历史 token（粗算，用于上下文窗口守卫）。 */
export function estimateHistoryTokens(messages) {
  let total = 0
  for (const m of messages) {
    const text = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => p.text ?? '').join('') : ''
    const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
    total += Math.ceil(cjk / 1.6 + (text.length - cjk) / 3.8)
    if (m.tool_calls) total += m.tool_calls.reduce((n, c) => n + Math.ceil((c.function?.arguments?.length ?? 0) / 3.8), 0)
    total += 4
  }
  return total
}

/* --------------------------- 会话粘性 --------------------------- */

/** 会话键：客户端显式给的优先，否则用「系统提示 + 首条用户消息」指纹。 */
export function sessionKeyOf({ headerSessionId, system, messages }) {
  if (typeof headerSessionId === 'string' && headerSessionId.trim()) {
    return 'h:' + createHash('sha256').update(headerSessionId.trim()).digest('hex').slice(0, 20)
  }
  const sys = typeof system === 'string' ? system : ''
  const firstUser = (messages ?? []).find((m) => m.role === 'user')
  const firstText = firstUser
    ? (typeof firstUser.content === 'string' ? firstUser.content
      : Array.isArray(firstUser.content) ? firstUser.content.map((p) => p.text ?? '').join('') : '')
    : ''
  if (!sys && !firstText) return null
  // 系统提示只取前 120 字：不同客户端的系统提示可能微调，但首条用户消息通常稳定
  return 'f:' + createHash('sha256').update(sys.slice(0, 120) + '\u0000' + firstText.slice(0, 200)).digest('hex').slice(0, 20)
}

export function getSticky(cfg, key, now = Date.now()) {
  if (!cfg.memory?.sticky || !key) return null
  const bindings = cfg.memory.bindings ?? {}
  const b = bindings[key]
  if (!b) return null
  if (b.expiresAt && b.expiresAt <= now) return null
  const up = cfg.upstreams[b.upstreamId]
  if (!up || up.enabled === false) return null
  if (!up.models?.some((m) => m.id === b.model)) return null
  return b
}

export function setSticky(cfg, key, binding) {
  if (!cfg.memory?.sticky || !key) return
  cfg.memory.bindings ??= {}
  const ttl = Number(cfg.memory.stickyTtlMs ?? 30 * 60 * 1000)
  cfg.memory.bindings[key] = {
    ...binding,
    expiresAt: Date.now() + ttl,
    boundAt: Date.now(),
  }
  // 有界：超出上限就淘汰最老的
  const max = Number(cfg.memory.maxSessions ?? 200)
  const keys = Object.keys(cfg.memory.bindings)
  if (keys.length > max) {
    keys.sort((a, b) => (cfg.memory.bindings[a].boundAt ?? 0) - (cfg.memory.bindings[b].boundAt ?? 0))
    for (const k of keys.slice(0, keys.length - max)) delete cfg.memory.bindings[k]
  }
}

export function dropSticky(cfg, key) {
  if (!key) return
  if (cfg.memory?.bindings) delete cfg.memory.bindings[key]
}

/** 会话统计（面板展示用）。 */
export function stickyStats(cfg, now = Date.now()) {
  const bindings = cfg.memory?.bindings ?? {}
  const live = Object.values(bindings).filter((b) => !b.expiresAt || b.expiresAt > now)
  const byModel = {}
  for (const b of live) {
    const k = `${b.upstreamId}/${b.model}`
    byModel[k] = (byModel[k] ?? 0) + 1
  }
  return { sticky: !!cfg.memory?.sticky, sessions: live.length, byModel }
}
