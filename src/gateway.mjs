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
 * 模型级额度状态（per upstream + model）。
 * 免费上游的额度是按「模型」扣的：某个模型配额耗尽，同源别的模型往往还能用。
 * 因此必须在模型粒度记冷却，否则一个模型挂了会把整个上游拖黑，白丢可用额度。
 */
export function modelStateOf(upstream, modelId) {
  const states = (upstream.modelState ??= {})
  const entry = states[modelId]
  if (entry) return { ok: entry.ok !== false, lastMs: entry.lastMs ?? 0, lastOkAt: entry.lastOkAt ?? 0, failCount: entry.failCount ?? 0, cooldownUntil: entry.cooldownUntil ?? 0, reason: entry.reason ?? '' }
  return { ok: null, lastMs: 0, lastOkAt: 0, failCount: 0, cooldownUntil: 0, reason: '' }
}

/** 某模型是否在冷却窗口内。 */
export function modelCooling(upstream, modelId, now = Date.now()) {
  return (modelStateOf(upstream, modelId).cooldownUntil ?? 0) > now
}

export function setModelState(upstream, modelId, patch) {
  upstream.modelState ??= {}
  upstream.modelState[modelId] = { ...(upstream.modelState[modelId] ?? {}), ...patch }
}

/**
 * 模型级冷却时长：免费额度是按模型扣的。
 *  402 FREE_LIMIT → 配额真耗尽，冷却 30 分钟（等额度窗口恢复）
 *  429           → 频率限流，用 retry-after 但**封顶 10 分钟**：上游常给夸张的 retry-after（半小时以上），
 *                  照抄会让池子长时间空转；封顶后到期由再生守护实测确认，恢复更快
 *  401/403       → 该模型无权访问，冷却 12 小时
 *  404           → 模型不存在，冷却 24 小时（基本不会再变）
 *  400           → 请求形态不对，冷却 10 分钟
 *  其他          → 不冷却模型（可能是上游整体问题）
 */
export function modelCooldownFor(status, retryAfterHeader) {
  const ra = Number(retryAfterHeader)
  if (status === 404) return 24 * 60 * 60 * 1000
  if (status === 401 || status === 403) return 12 * 60 * 60 * 1000
  if (status === 402) return 30 * 60 * 1000
  if (status === 429) return Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10 * 60 * 1000) : 5 * 60 * 1000
  if (status === 400) return 10 * 60 * 1000
  return 0
}

/** 让一个模型排序靠前/靠后：成功过的按实测延迟排，未知的居中，冷却的垫底。 */
function modelRank(upstream, modelId, now) {
  const st = modelStateOf(upstream, modelId)
  if (st.cooldownUntil > now) return { bucket: 2, key: st.cooldownUntil }
  if (st.ok === true) return { bucket: 0, key: st.lastMs || 9999 }
  if (st.ok === false) return { bucket: 1, key: st.failCount }
  return { bucket: 1, key: 5000 }
}

/** 门面模型名是否命中（含大小写与常见拼写差异）。 */
export function isFacadeModel(cfg, modelId) {
  const text = String(modelId ?? '').trim().toLowerCase()
  // 内部哨兵：网关自己把门面名换成这个标记，路由时必然走门面
  if (text === '__facade__') return true
  const facade = cfg.facade
  if (!facade?.enabled) return false
  if (!text) return true // 没给模型名也走门面
  const ids = [facade.modelId, facade.displayName, 'quchen-v1.1-pro', 'quchen', 'qai', 'auto', 'qai-auto', 'qai-smart', 'default']
    .filter(Boolean).map((x) => String(x).toLowerCase())
  return ids.includes(text)
}

/** 首选/回避的正则集合。 */
function preferenceRegexps(cfg) {
  const facade = cfg.facade ?? {}
  const preferred = (facade.preferred ?? []).map((s) => {
    try { return new RegExp(s, 'i') } catch { return null }
  }).filter(Boolean)
  const avoid = (facade.avoid ?? []).map((s) => {
    try { return new RegExp(s, 'i') } catch { return null }
  }).filter(Boolean)
  return { preferred, avoid }
}

/**
 * 门面路由优先级：
 *   0 = 命中首选名单（越靠前越好）
 *   1 = 其他模型
 *   2 = 命中「明确降智」名单（只在全都不可用时才用）
 */
function facadeRank(cfg, modelId) {
  const { preferred, avoid } = preferenceRegexps(cfg)
  for (let i = 0; i < preferred.length; i++) {
    if (preferred[i].test(modelId)) return { group: 0, order: i }
  }
  for (const re of avoid) if (re.test(modelId)) return { group: 2, order: 99 }
  return { group: 1, order: 50 }
}

/**
 * 选出可尝试的上游候选链。
 * 顺序：显式 provider → 门面/别名 → 模型 id 精确命中 → 全池。
 * 排序四档：成功过的快模型 → 未测 → 失败过 → 冷却中垫底。
 * 门面模式下再叠加「首选名单」优先级。
 */
export function pickCandidates(cfg, requestedModel, { needsTools = false, sticky = null } = {}) {
  const { provider, model } = parseRoute(requestedModel)
  const now = Date.now()
  const live = []
  const seen = new Set()

  const consider = (upstreamId, modelId, sourceRank, facadeHint) => {
    const up = cfg.upstreams[upstreamId]
    if (!up || up.enabled === false) return
    if (!modelId) return
    const dedupe = `${upstreamId}\u0000${modelId}`
    if (seen.has(dedupe)) return
    if (up.auth !== 'none' && availableKeys(up).length === 0) return
    seen.add(dedupe)
    const rank = modelRank(up, modelId, now)
    const toolsFit = needsTools ? (up.supportsTools === false ? 4 : up.supportsTools === true ? 0 : 2) : 0
    const tierBonus = up.tier === 'frontier' ? 0 : up.tier === 'balanced' ? 1 : 2
    const fac = facadeHint ?? facadeRank(cfg, modelId)
    live.push({
      upstreamId,
      model: modelId,
      upstream: up,
      rank: fac.group * 1000 + fac.order * 10 + rank.bucket * 3 + rank.key / 10000 + sourceRank + toolsFit + tierBonus,
    })
  }

  const facade = isFacadeModel(cfg, requestedModel)
  // 候选为 0 时也要退回全池：客户端给了奇怪模型名不该直接 503
  const autoLike = facade || live.length === 0 || model === 'auto' || provider === 'auto' || model === 'qai-auto' || model === 'qai-smart'

  if (sticky) {
    // 会话粘性优先：先只挂这个绑定，它不可用时再退回全池（外层还会补全池候选）
    consider(sticky.upstreamId, sticky.model, 0, { group: 0, order: -5 })
  }

  if (!autoLike && provider && provider !== 'auto') {
    consider(provider, model, 0, { group: 0, order: 0 })
  } else if (!autoLike) {
    const alias = cfg.aliases?.[model]
    if (Array.isArray(alias)) {
      alias.forEach((target, i) => {
        if (target === 'auto') return
        const idx = target.indexOf('/')
        if (idx > 0) consider(target.slice(0, idx), target.slice(idx + 1), i * 3, { group: 0, order: i })
      })
    }
    for (const [id, up] of Object.entries(cfg.upstreams)) {
      if (up.enabled === false) continue
      if (!up.models?.some((m) => m.id === model)) continue
      consider(id, model, 10, { group: 0, order: 10 })
    }
  }

  if (autoLike) {
    // 全池纳入，由 facadeRank 决定优先级（deepseek-v4.1-flash 永远最先）
    for (const [id, up] of Object.entries(cfg.upstreams)) {
      if (up.enabled === false) continue
      for (const m of up.models ?? []) consider(id, m.id, 20)
    }
  }

  const nowFilter = live.filter((c) => modelStateOf(c.upstream, c.model).cooldownUntil <= now)
  const cooling = live.filter((c) => modelStateOf(c.upstream, c.model).cooldownUntil > now)
  nowFilter.sort((a, b) => a.rank - b.rank)
  cooling.sort((a, b) => modelStateOf(a.upstream, a.model).cooldownUntil - modelStateOf(b.upstream, b.model).cooldownUntil)
  return [...nowFilter.map(strip), ...cooling.map(strip)]
}

function strip(c) { return { upstreamId: c.upstreamId, model: c.model, upstream: c.upstream } }

/** 所有候选里最早结束冷却的时刻；没有冷却返回 null。 */
export function earliestCooldown(cfg, candidates, now = Date.now()) {
  const stamps = []
  for (const c of candidates) {
    const up = cfg.upstreams[c.upstreamId]
    if (!up) continue
    const m = modelStateOf(up, c.model).cooldownUntil ?? 0
    if (m > now) stamps.push(m)
    const u = up.health?.cooldownUntil ?? 0
    if (u > now) stamps.push(u)
  }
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
