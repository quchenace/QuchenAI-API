/**
 * 上游调用层：模型发现、候选路由、密钥轮换、重试、流式透传。
 * OpenAI 兼容上游按字节流反向透传（保留 vendor 扩展字段与工具调用增量）。
 */
import { availableKeys, keyValue, log, markKeyFailure, markKeyOk, recordUsage } from './core.mjs'

/** 解析 "provider/model"；无前缀时用 model 本身作为模型名，provider 为空。 */
export function parseRoute(model) {
  const text = String(model || '').trim()
  if (!text) return { provider: null, model: '' }
  const slash = text.indexOf('/')
  if (slash <= 0) return { provider: null, model: text }
  const head = text.slice(0, slash)
  if (head === 'auto') return { provider: null, model: text }
  return { provider: head, model: text.slice(slash + 1) }
}

/** 上游 chat 端点：/v1 结尾补 /chat/completions；pollinations 直接打 baseURL。 */
export function chatURL(upstream) {
  const base = String(upstream.baseURL || '').replace(/\/+$/, '')
  if (upstream.template === 'pollinations' || base.endsWith('/openai')) return base
  if (upstream.kind === 'anthropic') return `${base}/messages`
  return base.endsWith('/v1') || /\/v\d/.test(base) ? `${base}/chat/completions` : `${base}/chat/completions`
}

function authHeaders(upstream, key) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  Object.assign(headers, upstream.headers || {})
  const value = keyValue(key)
  if (!value) return headers
  if (upstream.auth === 'x-api-key') headers['x-api-key'] = value
  else if (upstream.auth === 'none') { /* 匿名上游不接受 Authorization */ }
  else headers.authorization = `Bearer ${value}`
  return headers
}

/** 模型列表：拉上游 /models 并归一化。失败返回空数组而不是抛错。 */
export async function discoverModels(upstream, { timeoutMs = 20000 } = {}) {
  if (!upstream.modelsURL) return []
  const key = availableKeys(upstream)[0] ?? null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(upstream.modelsURL, {
      method: 'GET',
      headers: authHeaders(upstream, key),
      signal: controller.signal,
    })
    if (!res.ok) {
      log('discover 失败', upstream.id, res.status)
      return []
    }
    const data = await res.json()
    const list = Array.isArray(data) ? data : (data?.data ?? data?.models ?? [])
    const models = []
    let anyTools = null
    for (const item of list) {
      if (typeof item === 'string') { models.push({ id: item, name: item }); continue }
      // 支持三种真实形状：OpenAI {id}、Pollinations {name,aliases, tools}、GitHub {id,display_name}
      const id = item?.id ?? item?.name ?? item?.slug
      if (!id) continue
      models.push({
        id: String(id),
        name: String(item?.display_name ?? item?.name ?? id),
        contextWindow: item?.context_length ?? item?.context_window ?? item?.contextWindow ?? 131072,
        maxTokens: item?.max_output_tokens ?? item?.max_tokens ?? item?.maxTokens ?? 8192,
        ...item?.tier ? { tier: String(item.tier) } : {},
        ...Array.isArray(item?.aliases) && item.aliases.length ? { aliases: item.aliases.map(String) } : {},
      })
      if (typeof item?.tools === 'boolean') anyTools = (anyTools ?? false) || item.tools
      // 别名也作为可请求的 model id 暴露，客户端可直接用
      for (const alias of item?.aliases ?? []) {
        const aliasId = String(alias)
        if (models.some((m) => m.id === aliasId)) continue
        models.push({ id: aliasId, name: `${aliasId}（${id} 的别名）`, contextWindow: 131072, maxTokens: 8192 })
      }
    }
    return models.map((m) => (anyTools === null ? m : { ...m, supportsTools: anyTools }))
  } catch (error) {
    log('discover 异常', upstream.id, String(error?.message || error))
    return []
  } finally { clearTimeout(timer) }
}

/**
 * 选出可尝试的上游候选链。
 * 顺序：显式 provider → 别名表 → 所有启用上游中含该模型的 → auto（按健康度+能力排序）。
 * 上游级冷却中的来源会排到最后（除非它是唯一选择），避免每次请求都撞限速。
 */
export function pickCandidates(cfg, requestedModel, { needsTools = false } = {}) {
  const { provider, model } = parseRoute(requestedModel)
  const now = Date.now()
  const out = []
  const cooling = []
  const push = (upstreamId, modelId, bucket = out) => {
    const up = cfg.upstreams[upstreamId]
    if (!up || up.enabled === false) return
    if (!modelId) return
    if (out.some((c) => c.upstreamId === upstreamId && c.model === modelId)) return
    if (cooling.some((c) => c.upstreamId === upstreamId && c.model === modelId)) return
    const keys = availableKeys(up)
    if (keys.length === 0) return
    const entry = { upstreamId, model: modelId, upstream: up }
    // 上游整体在冷却（被限速过）→ 排到最后，只有别的都没了才用它
    if ((up.health?.cooldownUntil ?? 0) > now) cooling.push(entry)
    else bucket.push(entry)
  }

  if (provider && provider !== 'auto') {
    push(provider, model)
  } else {
    const alias = cfg.aliases?.[model]
    if (Array.isArray(alias)) {
      for (const target of alias) {
        if (target === 'auto') continue
        const idx = target.indexOf('/')
        if (idx > 0) push(target.slice(0, idx), target.slice(idx + 1))
      }
    }
    if (provider !== 'auto') {
      for (const [id, up] of Object.entries(cfg.upstreams)) {
        if (up.enabled === false) continue
        if (!up.models?.some((m) => m.id === model)) continue
        push(id, model)
      }
    }
  }

  const wanted = out.length === 0 || model === 'auto' || provider === 'auto'
  if (wanted) {
    const enabled = Object.values(cfg.upstreams).filter((u) => u.enabled !== false && availableKeys(u).length > 0)
    const score = (u) => {
      const keys = availableKeys(u).filter(Boolean).length
      const health = u.health ?? {}
      const cool = (health.cooldownUntil ?? 0) > now ? -6 : 0
      const recentFail = (health.failStreak ?? 0) > 0 ? -3 : 0
      const tool = needsTools ? (u.supportsTools === false ? -4 : u.supportsTools === true ? 3 : 0) : 0
      return (u.free ? 3 : 0) + (keys > 0 ? 2 : 0) + (u.models?.length ? 1 : 0) + recentFail + tool + cool
    }
    enabled.sort((a, b) => score(b) - score(a))
    for (const up of enabled) {
      for (const m of (up.models ?? []).slice(0, 6)) push(up.id, m.id)
    }
  }
  return [...out, ...cooling]
}

/** 所有候选里最早结束冷却的时刻；没有冷却返回 null。 */
export function earliestCooldown(cfg, candidates, now = Date.now()) {
  const stamps = candidates
    .map((c) => cfg.upstreams[c.upstreamId]?.health?.cooldownUntil ?? 0)
    .filter((t) => t > now)
  if (!stamps.length) return null
  return Math.min(...stamps)
}

/** 把请求体里的 model 换成上游实际模型。 */
function rewriteBody(body, model) {
  const next = raiseTokenFloor({ ...body, model }, model)
  delete next.qai
  return next
}

function estimateTokens(text) {
  const s = String(text || '')
  if (!s) return 0
  const cjk = (s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length
  const rest = s.length - cjk
  return Math.ceil(cjk / 1.6 + rest / 3.8)
}

function messagesText(messages) {
  if (!Array.isArray(messages)) return ''
  return messages.map((m) => {
    if (typeof m?.content === 'string') return m.content
    if (Array.isArray(m?.content)) return m.content.map((c) => c?.text ?? '').join('')
    if (Array.isArray(m?.tool_calls)) return m.tool_calls.map((t) => t?.function?.arguments ?? '').join('')
    return ''
  }).join('\n')
}

function cooldownFor(status, retryAfterHeader) {
  const ra = Number(retryAfterHeader)
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra, 3600) * 1000
  if (status === 429) return 60_000
  if (status === 401 || status === 402 || status === 403) return 6 * 60 * 60 * 1000
  return 30_000
}

/**
 * 执行一次上游请求，返回 Response。失败抛 UpstreamError（带 status/retryable）。
 */
export async function callUpstream({ cfg, candidate, body, key, signal }) {
  const up = candidate.upstream
  const url = chatURL(up)
  const headers = authHeaders(up, key)
  const payload = rewriteBody(body, candidate.model)
  if (up.kind !== 'anthropic' && payload.stream) {
    // OpenAI 官方/openrouter 支持 stream_options，其余上游会忽略未知字段
    if (!payload.stream_options) payload.stream_options = { include_usage: true }
  }
  const controller = new AbortController()
  const timeoutMs = cfg.routing?.upstreamTimeoutMs ?? 180000
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
  const onAbort = () => controller.abort('client')
  if (signal) {
    if (signal.aborted) controller.abort('client')
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    log('上游请求', `${up.id} → ${url}`, candidate.model, keyValue(key) ? 'key' : 'anon')
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal })
    return { res, controller, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) } }
  } catch (error) {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    throw error
  }
}

/** 上游错误转成诊断对象。 */
export function failureInfo(res, text) {
  return {
    status: res?.status ?? 0,
    statusText: res?.statusText ?? '',
    retryAfter: res?.headers?.get('retry-after') ?? null,
    detail: String(text || '').slice(0, 600),
  }
}

export function shouldRetry(cfg, status) {
  const list = cfg.routing?.retryOn ?? [429, 500, 502, 503, 504]
  return list.includes(status) || status === 0
}

/** 推理型模型（正文之前要先生成 CoT）需要的最低输出预算，低于此值必然被 length 截断。 */
const REASONING_MODEL_HINTS = /(glm|kimi|think|reason|v4\.pro|-pro$|evolving)/i

/**
 * 请求体 token 下限修正：推理型模型至少给 REASONING_MIN_TOKENS。
 * 客户端只给 100 时，直接抬到下限，省掉"先空回复再放大预算"的一次来回。
 */
export const REASONING_MIN_TOKENS = 2048

export function raiseTokenFloor(body, upstreamModel) {
  if (!upstreamModel || !REASONING_MODEL_HINTS.test(upstreamModel)) return body
  const current = Number(body.max_tokens ?? body.max_output_tokens ?? 0)
  if (current >= REASONING_MIN_TOKENS) return body
  const next = { ...body }
  if (next.max_tokens != null || next.max_output_tokens == null) next.max_tokens = REASONING_MIN_TOKENS
  if (next.max_output_tokens != null) next.max_output_tokens = REASONING_MIN_TOKENS
  return next
}

export { authHeaders, estimateTokens, messagesText, cooldownFor, rewriteBody, reasoningStarved }

/** 推理型模型把 token 全花在 reasoning_content、正文为空、且被 length 截断。 */
function reasoningStarved(json) {
  if (!json || typeof json !== 'object') return false
  const choice = json.choices?.[0]
  if (!choice) return false
  const msg = choice.message ?? {}
  const content = typeof msg.content === 'string' ? msg.content.trim() : ''
  const reasoning = msg.reasoning_content ?? msg.reasoning ?? choice.delta?.reasoning_content
  return content.length === 0 && String(reasoning ?? '').length > 0 && choice.finish_reason === 'length'
}
