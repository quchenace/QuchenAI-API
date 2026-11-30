/**
 * QuchenAI-API HTTP 服务：OpenAI / Anthropic 兼容端点 + 管理面板 API。
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureHome, loadConfig, saveConfig, log, paths, newClientKey, readUsage, usageSummary,
  templateUpstream, TEMPLATES, keyValue, markKeyFailure, markKeyOk, recordUsage,
} from './core.mjs'
import {
  callUpstream, pickCandidates, discoverModels, failureInfo, shouldRetry, cooldownFor,
  chatURL, estimateTokens, messagesText, parseRoute, earliestCooldown, reasoningStarved,
  modelStateOf, setModelState, modelCooling, modelCooldownFor, isFacadeModel,
} from './gateway.mjs'
import {
  sanitizeMessages, shapeHistory, estimateHistoryTokens, sessionKeyOf,
  getSticky, setSticky, dropSticky, stickyStats,
} from './memory.mjs'
import { anthropicToOpenAI, openAIToAnthropic, openAISSEToAnthropic, sseEvents } from './anthropic.mjs'
import { applyToClients } from './apply.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = join(HERE, '..', 'web')
const VERSION = '1.0.0'

/* ------------------------------- 工具 ------------------------------- */
function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
    ...headers,
  })
  res.end(body)
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*' })
  res.end(text)
}

async function readBody(req, limit = 64 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try { return JSON.parse(text) } catch { throw new Error('请求体不是合法 JSON') }
}

function isLoopback(req) {
  const addr = req.socket?.remoteAddress ?? ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === ''
}

function presentKey(token) {
  const auth = token.get?.('authorization') ?? ''
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  const alt = token.get?.('x-api-key')
  if (alt) return alt.trim()
  return ''
}

/** 校验客户端 key；回环访问放行。 */
function authorize(req, cfg) {
  if (!cfg.requireKey) return true
  const key = presentKey(req.headers) || new URL(req.url, 'http://x').searchParams.get('key') || ''
  if (key && cfg.clientKeys.includes(key)) return true
  if (isLoopback(req)) return true
  return false
}

function maskKey(value) {
  const v = String(value ?? '')
  if (v.length <= 10) return '*'.repeat(v.length)
  return v.slice(0, 6) + '…' + v.slice(-4)
}

function publicConfig(cfg, { reveal = false } = {}) {
  return {
    ...cfg,
    clientKeys: cfg.clientKeys.map((k) => (reveal ? k : maskKey(k))),
    upstreams: Object.fromEntries(Object.entries(cfg.upstreams).map(([id, up]) => [id, {
      ...up,
      keys: up.keys.map((k) => {
        const value = keyValue(k)
        const meta = typeof k === 'object' ? { failCount: k.failCount ?? 0, cooldownUntil: k.cooldownUntil ?? 0, lastOkAt: k.lastOkAt ?? 0, label: k.label ?? null } : {}
        return { value: reveal ? value : maskKey(value), ...meta, cooling: (meta.cooldownUntil ?? 0) > Date.now() }
      }),
      keyCount: up.keys.length,
      readyKeys: up.keys.filter((k) => !(typeof k === 'object' && k.cooldownUntil > Date.now())).length,
    }])),
  }
}

export function modelCatalog(cfg) {
  // 门面模式：客户端只看到一个模型名，内部路由完全隐藏
  if (cfg.facade?.enabled) {
    const facade = cfg.facade
    const enabledUps = Object.values(cfg.upstreams).filter((u) => u.enabled !== false)
    const ready = enabledUps.some((u) => u.auth === 'none' || u.keys.length > 0)
    return [{
      id: facade.modelId ?? 'QuChen-v1.1-pro',
      object: 'model',
      created: 0,
      owned_by: 'quchenai',
      display_name: facade.displayName ?? 'QuChen v1.1 Pro',
      description: facade.description ?? '',
      provider: 'quchenai',
      facade: true,
      free: true,
      ready,
      // 客户端可见的能力：取池内最大窗口，避免客户端按小窗口截断历史
      context_window: enabledUps.reduce((n, u) => Math.max(n, Number(u.models?.[0]?.contextWindow ?? 131072)), 131072),
      max_output_tokens: 8192,
    }]
  }
  const models = []
  for (const [id, up] of Object.entries(cfg.upstreams)) {
    if (up.enabled === false) continue
    for (const m of up.models ?? []) {
      models.push({
        id: `${id}/${m.id}`,
        object: 'model',
        created: 0,
        owned_by: id,
        display_name: m.name ?? m.id,
        provider: id,
        upstream_model: m.id,
        context_window: m.contextWindow ?? 131072,
        max_output_tokens: m.maxTokens ?? 8192,
        free: !!up.free,
        ready: up.auth === 'none' || up.keys.some((k) => !(typeof k === 'object' && k.cooldownUntil > Date.now())),
      })
    }
  }
  for (const [name, targets] of Object.entries(cfg.aliases ?? {})) {
    models.push({
      id: name, object: 'model', created: 0, owned_by: 'qai-alias', display_name: `${name}（智能路由）`,
      alias: true, targets, free: true, ready: targets.some((t) => {
        const i = t.indexOf('/')
        const up = i > 0 ? cfg.upstreams[t.slice(0, i)] : null
        return up && up.enabled !== false && (up.auth === 'none' || up.keys.length > 0)
      }),
    })
  }
  return models
}

/* --------------------------- 上游调用封装 --------------------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* -------- 进程内共享配置 --------
 * 关键：dispatch 每次请求都要读配置，但模型级冷却状态是刚写进对象的、
 * 还没落盘。如果每次都 loadConfig() 重新读盘，这些状态会被立刻丢弃，
 * 表现为「同一个死模型被反复撞」。所以这里维持一份带 mtime 失效的共享实例。 */
let cfgCache = { cfg: null, mtime: 0 }

export function cfgNow() {
  let mtime = 0
  try { mtime = statSync(paths.config).mtimeMs } catch { /* 首次尚未生成 */ }
  if (!cfgCache.cfg || mtime !== cfgCache.mtime) {
    cfgCache.cfg = loadConfig()
    cfgCache.mtime = mtime
  }
  return cfgCache.cfg
}

/** 落盘并把共享实例的 mtime 对齐，避免自己写完后立刻失效重读。 */
export function persistNow(cfg) {
  saveConfig(cfg)
  try { cfgCache.cfg = cfg; cfgCache.mtime = statSync(paths.config).mtimeMs } catch { cfgCache.cfg = cfg }
}

/** 配置落盘节流：模型级状态变化很频繁，5 秒内合并成一次写，避免写风暴。 */
let lastSaveAt = 0
let saveTimer = null
function persistSoon(cfg) {
  const now = Date.now()
  if (now - lastSaveAt > 5000) {
    lastSaveAt = now
    persistNow(cfg)
    return
  }
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    lastSaveAt = Date.now()
    persistNow(cfgCache.cfg ?? cfg)
  }, 5000)
  saveTimer.unref?.()
}

/**
 * 上游健康度：连续失败会把它排到候选链后面，凭证级失败会写入上游冷却。
 */
function bumpHealth(cfg, upstreamId, ok, { cooldownMs = 0 } = {}) {
  const up = cfg.upstreams[upstreamId]
  if (!up) return
  const health = { failStreak: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0, ...(up.health ?? {}) }
  const before = health.failStreak
  if (ok) { health.failStreak = 0; health.lastOkAt = Date.now(); health.cooldownUntil = 0 }
  else {
    health.failStreak = before + 1
    health.lastFailAt = Date.now()
    if (cooldownMs > 0) health.cooldownUntil = Math.max(health.cooldownUntil ?? 0, Date.now() + cooldownMs)
  }
  up.health = health
  if (ok ? before !== 0 : health.failStreak <= 3) persistSoon(cfg)
}

/**
  const up = cfg.upstreams[upstreamId]
  if (!up) return
  const health = { failStreak: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0, ...(up.health ?? {}) }
  const before = health.failStreak
  if (ok) { health.failStreak = 0; health.lastOkAt = Date.now(); health.cooldownUntil = 0 }
  else {
    health.failStreak = before + 1
    health.lastFailAt = Date.now()
    if (cooldownMs > 0) health.cooldownUntil = Math.max(health.cooldownUntil ?? 0, Date.now() + cooldownMs)
  }
  up.health = health
  if (ok ? before !== 0 : health.failStreak <= 3) persistNow(cfg)
}

/**
 * 把上游响应整理成可用结果。
 * 上游可能返回 200 但内容不是 JSON / 不是 SSE（网关被劫持、代理返回 HTML、错误页等），
 * 这类"假成功"必须当成上游故障继续换源，不能让整个请求失败。
 */
async function validateUpstream(res, stream) {
  if (stream) {
    const ct = res.headers.get('content-type') ?? ''
    if (ct.includes('event-stream')) return { ok: true, res }
    // content-type 不可信时嗅探首块：SSE 一定以 data:/event: 开头
    const reader = res.body?.getReader()
    if (!reader) return { ok: true, res }
    const first = await reader.read()
    const head = first.value ? new TextDecoder().decode(first.value).trimStart() : ''
    const rest = new ReadableStream({
      start(controller) {
        if (first.value) controller.enqueue(first.value)
      },
      async pull(controller) {
        const { value, done } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel(reason) { reader.cancel(reason).catch(() => {}) },
    })
    if (head.startsWith('data:') || head.startsWith('event:')) {
      return { ok: true, res: { ...res, body: rest, headers: res.headers, status: res.status } }
    }
    const text = await new Response(rest).text().catch(() => head)
    return { ok: false, detail: text.slice(0, 300) || head.slice(0, 300), status: 502 }
  }
  const text = await res.text().catch(() => '')
  try {
    return { ok: true, json: JSON.parse(text), text }
  } catch {
    return { ok: false, detail: `上游返回非 JSON：${text.slice(0, 300) || '(空响应)'}`, status: 502 }
  }
}

/**
 * 判断一次成功响应是否"内容被 reasoning 吃光"（实现见 gateway.mjs，供两处共用）。
 */

/**
 * 依次尝试候选链，成功即返回。
 * 智能点：同上游多模型入链、可重试状态同候选二次尝试、连续失败上游自动降权、
 * 假成功（200 但内容非法）也换源、推理模型预算自愈、全部来源限流时按最早冷却时刻排队放行。
 */
async function dispatch(cfg, model, body, {
  signal, needsTools = false, queued = false, stream = false, escalations = 0,
  sticky = null, historyTokens = 0, contextGuard = true, sessionKey = null,
} = {}) {
  const candidates = pickCandidates(cfg, model, { needsTools, sticky })
  // 会话粘性：只是把绑定的模型排到最前（已在 pickCandidates 里做了），
  // 若它不可用，候选链后续仍会覆盖全池，不会因此失败。
  // 上下文守卫：历史超过模型窗口的 80% 时，跳过窗口太小的候选，避免被上游截断而"失忆"
  const ratio = Number(cfg.memory?.contextGuardRatio ?? 0.8)
  const filtered = (contextGuard && historyTokens > 0)
    ? candidates.filter((c) => {
      const win = Number(c.upstream?.contextWindow ?? 131072)
      const modelWin = (c.upstream?.models ?? []).find((m) => m.id === c.model)?.contextWindow
      const cap = Number(modelWin ?? win) || 131072
      return historyTokens <= cap * ratio
    })
    : candidates
  const usable = filtered.length ? filtered : candidates
  if (!usable.length) {
    return {
      ok: false,
      attempts: [],
      error: {
        status: 503,
        type: 'qai_no_upstream',
        message: `没有可用上游能服务模型「${model}」。请在 QuchenAI 面板启用上游或补充 key（http://${cfg.host}:${cfg.port}）。`,
      },
    }
  }
  const attempts = []
  const budget = Math.max(1, cfg.routing?.maxAttempts ?? 8)
  let tried = 0
  let lastLimited = 0
  for (const candidate of usable) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) break
      const live = cfgNow()
      const up = live.upstreams[candidate.upstreamId]
      if (!up || up.enabled === false) break
      const keys = up.keys
      const usableKeys = keys.length ? keys.filter((k) => !(typeof k === 'object' && k.cooldownUntil > Date.now())) : [null]
      // 全部 key 都冷却中：跳过该上游（等冷却结束或换下一个来源），不硬打限流
      const keyPool = usableKeys.length ? usableKeys : (up.auth === 'none' ? [null] : [])
      if (keyPool.length === 0) {
        attempts.push({ provider: candidate.upstreamId, model: candidate.model, status: 429, ms: 0, detail: '该上游所有 key 处于冷却中，已跳过' })
        continue
      }
      let retryable = false
      for (const key of keyPool) {
        if (tried >= budget) break
        tried++
        const started = Date.now()
        try {
          const { res, cleanup } = await callUpstream({ cfg: live, candidate: { ...candidate, upstream: up }, body, key, signal })
          if (!res.ok) {
            const text = await res.text().catch(() => '')
            cleanup()
            const info = failureInfo(res, text)
            attempts.push({ provider: candidate.upstreamId, model: candidate.model, status: res.status, ms: Date.now() - started, detail: info.detail.slice(0, 240) })
            const cooling = cooldownFor(res.status, info.retryAfter)
            retryable = shouldRetry(live, res.status)
            // 模型级冷却：免费上游额度是按模型扣的，只掐死这一个模型，别连累同源其他模型
            const modelCooldown = modelCooldownFor(res.status, info.retryAfter)
            if (modelCooldown > 0) {
              setModelState(up, candidate.model, {
                ok: false,
                failCount: (modelStateOf(up, candidate.model).failCount ?? 0) + 1,
                cooldownUntil: Date.now() + modelCooldown,
                reason: `HTTP ${res.status}`,
              })
            }
            if (key) markKeyFailure(live, candidate.upstreamId, key, { cooldownMs: cooling, reason: `HTTP ${res.status}` })
            // 上游整体惩罚要轻：只有 401/403（凭证级）才掐上游，429/402 是模型级额度问题
            const upstreamCooldown = res.status === 401 || res.status === 403 ? cooling : 0
            bumpHealth(live, candidate.upstreamId, false, { cooldownMs: upstreamCooldown })
            if (res.status === 402 || res.status === 429) lastLimited++
            log('上游失败', candidate.upstreamId, `${candidate.model} ${res.status}`, `${modelCooldown ? '模型冷却' + Math.round(modelCooldown / 1000) + 's ' : ''}${info.detail.slice(0, 180)}`)
            if (!retryable) break
            continue
          }
          const checked = await validateUpstream(res, stream)
          if (!checked.ok) {
            cleanup?.()
            attempts.push({ provider: candidate.upstreamId, model: candidate.model, status: checked.status, ms: Date.now() - started, detail: String(checked.detail).slice(0, 240) })
            bumpHealth(live, candidate.upstreamId, false)
            if (key) markKeyFailure(live, candidate.upstreamId, key, { cooldownMs: 120000, reason: '上游返回内容非法' })
            log('上游假成功', candidate.upstreamId, String(checked.detail).slice(0, 200))
            retryable = true
            continue
          }
          if (key) markKeyOk(live, candidate.upstreamId, key)
          bumpHealth(live, candidate.upstreamId, true)
          // 记下这个模型的实测延迟：下次排序会把它排到前面（越快越优先）
          setModelState(up, candidate.model, {
            ok: true, failCount: 0, cooldownUntil: 0,
            lastMs: Date.now() - started, lastOkAt: Date.now(), reason: '',
          })
          // 推理模型把预算吃光、正文为空：放大 4 倍预算重放一次（最多 2 次）
          if (!stream && escalations < 2 && reasoningStarved(checked.json)) {
            const current = Number(body.max_tokens) || 2048
            const bumped = Math.min(current * 4, 32000)
            log('推理预算自愈', `${candidate.upstreamId}/${candidate.model}`, `${current} → ${bumped}`)
            return dispatch(live, model, { ...body, max_tokens: bumped }, { signal, needsTools, queued, stream, escalations: escalations + 1 })
          }
          bindSession(live, sessionKey, candidate)
          return { ok: true, res: checked.res, json: checked.json, cleanup, candidate, key, ms: Date.now() - started }
        } catch (error) {
          attempts.push({ provider: candidate.upstreamId, model: candidate.model, status: 0, ms: Date.now() - started, detail: String(error?.message || error) })
          bumpHealth(live, candidate.upstreamId, false)
          retryable = true
          log('上游异常', candidate.upstreamId, String(error?.message || error))
          if (signal?.aborted) break
        }
      }
      if (tried >= budget || !retryable || signal?.aborted) break
      // 上游明确限流时退避一次再试同源其他模型
      await sleep(attempt === 0 ? 900 : 0)
    }
    if (tried >= budget || signal?.aborted) break
  }

  // 全部候选都因限流失败：排队到最早冷却结束再放行一次（客户端侧表现为"稍慢"而不是报错）
  if (!queued && lastLimited > 0 && !signal?.aborted) {
    const fresh = cfgNow()
    const cool = earliestCooldown(fresh, pickCandidates(fresh, model, { needsTools }))
    const waitMs = cool == null ? 0 : cool - Date.now()
    const maxWait = Number(fresh.routing?.queueMaxWaitMs ?? 75000)
    if (waitMs > 0 && waitMs <= maxWait) {
      log('全部来源限流，排队等待', `${Math.round(waitMs / 1000)}s`)
      await sleep(waitMs + 300)
      if (!signal?.aborted) return dispatch(cfgNow(), model, body, { signal, needsTools, queued: true })
    }
  }

  return {
    ok: false,
    attempts,
    error: {
      status: 502,
      type: 'qai_upstream_failed',
      message: `所有上游都失败了（尝试 ${attempts.length} 次）。最近错误：${attempts.at(-1)?.detail ?? '无'}`,
      attempts,
    },
  }
}

function errorPayload(format, status, error) {
  if (format === 'anthropic') {
    return { type: 'error', error: { type: error.type ?? 'api_error', message: error.message, attempts: error.attempts }, status }
  }
  return { error: { message: error.message, type: error.type ?? 'api_error', code: status, attempts: error.attempts } }
}

/* ------------------------- 门面 + 记忆 预处理 ------------------------ */
/**
 * 统一入口预处理：归一化历史 → 算会话键 → 取粘性绑定 → 换成门面请求。
 * 返回 { body, sessionKey, sticky, requestedModel }。
 */
function prepareRequest(req, cfg, body, { protocol } = {}) {
  const facade = cfg.facade ?? {}
  const requestedModel = String(body?.model ?? '').trim()
  const wantFacade = !requestedModel || isFacadeModel(cfg, requestedModel)

  // 1) 历史归一化：剥掉上一个模型的私有字段，保证任意模型都读得懂同一段历史
  if (cfg.memory?.sanitize !== false && Array.isArray(body?.messages)) {
    body.messages = sanitizeMessages(body.messages)
  }
  if (Array.isArray(body?.messages) && body.messages.length) {
    body.messages = shapeHistory(body.messages)
  }

  // 2) 会话键与粘性绑定
  const headerSessionId = req?.headers?.['x-qai-session'] ?? req?.headers?.['x-session-id'] ?? req?.headers?.['x-conversation-id']
  const sessionKey = sessionKeyOf({ headerSessionId, system: body?.system ?? (body?.messages?.[0]?.role === 'system' ? body.messages[0].content : ''), messages: body?.messages })
  const sticky = sessionKey ? getSticky(cfg, sessionKey) : null

  // 3) 门面：把任何未知/门面模型名统一换成一个内部路由标记，由 pickCandidates 展开
  let routeModel = requestedModel
  if (wantFacade) routeModel = facade.enabled ? '__facade__' : 'auto'

  return {
    body: { ...body, model: routeModel },
    displayModel: wantFacade && facade.enabled ? (facade.modelId ?? 'QuChen-v1.1-pro') : requestedModel,
    sessionKey,
    sticky,
    historyTokens: estimateHistoryTokens(body?.messages ?? []),
    protocol,
  }
}

/** 请求成功后绑定/重绑会话（换模型后立刻重绑，避免下一句又换）。 */
function bindSession(cfg, sessionKey, candidate) {
  if (!sessionKey) return
  setSticky(cfg, sessionKey, { upstreamId: candidate.upstreamId, model: candidate.model })
}

/** 候选不可用时解绑，下次重新选。 */
function unbindIfChanged(cfg, sessionKey, candidate) {
  if (!sessionKey) return
  const b = getSticky(cfg, sessionKey)
  if (b && (b.upstreamId !== candidate.upstreamId || b.model !== candidate.model)) dropSticky(cfg, sessionKey)
}

/* ------------------------- OpenAI chat completions ------------------- */
async function handleChatCompletions(req, res, body) {
  const cfg = cfgNow()
  if (!authorize(req, cfg)) return sendJson(res, 401, errorPayload('openai', 401, { type: 'unauthorized', message: '缺少或错误的 API key（Authorization: Bearer <key>）' }))
  if (!body?.model) body.model = cfg.facade?.modelId ?? 'QuChen-v1.1-pro'
  body.messages = body.messages ?? []
  const stream = !!body.stream

  const prep = prepareRequest(req, cfg, body, { protocol: 'openai' })
  // 门面模式下把 upstream 看到的 model 名换成门面名以外的内部标记会被 pickCandidates 忽略，
  // 所以这里直接把请求体里的 model 保留为门面名，只在路由时用 prep.body.model
  const result = await dispatch(cfg, prep.body.model, { ...prep.body, model: prep.body.model }, {
    signal: reqAbort(res),
    needsTools: Array.isArray(body.tools) && body.tools.length > 0,
    stream,
    sticky: prep.sticky,
    historyTokens: prep.historyTokens,
    sessionKey: prep.sessionKey,
  })
  if (!result.ok) {
    recordUsage({ provider: null, model: prep.displayModel, status: result.error.status, error: result.error.message })
    return sendJson(res, result.error.status === 503 ? 503 : 502, errorPayload('openai', result.error.status, result.error))
  }

  const { res: upstreamRes, cleanup, candidate } = result
  const modelOut = prep.displayModel
  const started = Date.now()

  if (stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
      'x-qai-provider': candidate.upstreamId,
      'x-qai-model': candidate.model,
    })
    let promptTokens = 0
    let completionTokens = 0
    let textOut = ''
    try {
      for await (const ev of sseEvents(upstreamRes.body)) {
        if (ev.data === '[DONE]') {
          res.write('data: [DONE]\n\n')
          break
        }
        res.write(`data: ${ev.data}\n\n`)
        try {
          const json = JSON.parse(ev.data)
          if (json.usage?.prompt_tokens) promptTokens = json.usage.prompt_tokens
          if (json.usage?.completion_tokens) completionTokens = json.usage.completion_tokens
          const delta = json.choices?.[0]?.delta?.content
          if (typeof delta === 'string') textOut += delta
        } catch { /* 非 JSON 行原样透传 */ }
      }
    } catch (error) {
      res.write(`data: ${JSON.stringify({ error: { message: String(error?.message || error), type: 'stream_error' } })}\n\n`)
    } finally {
      cleanup()
      res.end()
      if (!promptTokens) promptTokens = estimateTokens(messagesText(body.messages))
      if (!completionTokens) completionTokens = estimateTokens(textOut)
      recordUsage({
        provider: candidate.upstreamId, model: `${candidate.upstreamId}/${candidate.model}`,
        stream: true, promptTokens, completionTokens, ms: Date.now() - started, status: 200, requested: body.model,
      })
    }
    return
  }

  // 非流式：dispatch 已完成 JSON 校验，这里直接用
  const json = result.json
  cleanup?.()
  if (json && typeof json === 'object' && !json.model) json.model = modelOut
  if (json && typeof json === 'object' && body.model && !body.qai?.rawModel) json.model = modelOut
  res.setHeader('x-qai-provider', candidate.upstreamId)
  res.setHeader('x-qai-model', candidate.model)
  const usage = json?.usage ?? {}
  recordUsage({
    provider: candidate.upstreamId, model: `${candidate.upstreamId}/${candidate.model}`, stream: false,
    promptTokens: usage.prompt_tokens ?? estimateTokens(messagesText(body.messages)),
    completionTokens: usage.completion_tokens ?? estimateTokens(json?.choices?.[0]?.message?.content ?? ''),
    ms: Date.now() - started, status: 200, requested: body.model,
  })
  return sendJson(res, 200, json)
}

/* ---------------------------- Anthropic 消息 ------------------------- */
async function handleMessages(req, res, body) {
  const cfg = cfgNow()
  if (!authorize(req, cfg)) {
    return sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: '缺少或错误的 API key（x-api-key 或 Authorization: Bearer）' } })
  }
  if (!body?.model) body.model = cfg.facade?.modelId ?? 'QuChen-v1.1-pro'
  const requestId = 'msg_qai_' + Math.random().toString(36).slice(2, 12)
  const openaiBody = anthropicToOpenAI(body)

  // 与 OpenAI 端点同一套门面 + 记忆预处理，保证两个协议行为一致
  const prep = prepareRequest(req, cfg, openaiBody, { protocol: 'anthropic' })
  const result = await dispatch(cfg, prep.body.model, prep.body, {
    signal: reqAbort(res),
    needsTools: Array.isArray(openaiBody.tools) && openaiBody.tools.length > 0,
    stream: !!body.stream,
    sticky: prep.sticky,
    historyTokens: prep.historyTokens,
    sessionKey: prep.sessionKey,
  })
  if (!result.ok) {
    recordUsage({ provider: null, model: prep.displayModel, status: result.error.status, error: result.error.message })
    return sendJson(res, result.error.status === 503 ? 503 : 502, errorPayload('anthropic', result.error.status, result.error))
  }
  const { res: upstreamRes, cleanup, candidate } = result
  const modelOut = prep.displayModel
  const started = Date.now()

  if (body.stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
      'x-qai-provider': candidate.upstreamId,
    })
    let completionTokens = 0
    let textOut = ''
    try {
      for await (const ev of openAISSEToAnthropic(sseEvents(upstreamRes.body), { model: modelOut, requestId })) {
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`)
        if (ev.event === 'content_block_delta' && ev.data?.delta?.type === 'text_delta') textOut += ev.data.delta.text
        if (ev.event === 'message_delta' && ev.data?.usage?.output_tokens) completionTokens = ev.data.usage.output_tokens
      }
    } catch (error) {
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'stream_error', message: String(error?.message || error) } })}\n\n`)
    } finally {
      cleanup()
      res.end()
      recordUsage({
        provider: candidate.upstreamId, model: `${candidate.upstreamId}/${candidate.model}`, stream: true,
        promptTokens: estimateTokens(messagesText(openaiBody.messages)),
        completionTokens: completionTokens || estimateTokens(textOut),
        ms: Date.now() - started, status: 200, requested: body.model, protocol: 'anthropic',
      })
    }
    return
  }

  const json = result.json
  cleanup?.()
  const message = openAIToAnthropic(json, { model: modelOut, requestId })
  message.usage.prompt_tokens = json?.usage?.prompt_tokens ?? estimateTokens(messagesText(openaiBody.messages))
  res.setHeader('x-qai-provider', candidate.upstreamId)
  recordUsage({
    provider: candidate.upstreamId, model: `${candidate.upstreamId}/${candidate.model}`, stream: false,
    promptTokens: message.usage.input_tokens, completionTokens: message.usage.output_tokens,
    ms: Date.now() - started, status: 200, requested: body.model, protocol: 'anthropic',
  })
  return sendJson(res, 200, message)
}

/* ------------------------------ 路由测试 ---------------------------- */
async function handleTest(body) {
  const cfg = cfgNow()
  const model = body?.model ?? 'auto'
  const probe = {
    model,
    messages: [{ role: 'user', content: body?.prompt ?? '回复一个字：OK' }],
    max_tokens: 32,
    stream: false,
  }
  const started = Date.now()
  const result = await dispatch(cfg, model, probe)
  if (!result.ok) return { ok: false, ms: Date.now() - started, error: result.error }
  try {
    result.cleanup?.()
    const json = result.json
    const content = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? ''
    recordUsage({ provider: result.candidate.upstreamId, model: `${result.candidate.upstreamId}/${result.candidate.model}`, stream: false, promptTokens: 0, completionTokens: 0, ms: Date.now() - started, status: 200, requested: model, test: true })
    return { ok: true, ms: Date.now() - started, provider: result.candidate.upstreamId, model: result.candidate.model, sample: String(content).slice(0, 240) }
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: { message: String(error?.message || error) } }
  }
}

/* ------------------------------ 管理 API ---------------------------- */
async function handleAdmin(req, res, url) {
  const cfg = cfgNow()
  const pathname = url.pathname.replace(/^\/admin\/api/, '') || '/'
  const method = req.method ?? 'GET'
  const loopback = isLoopback(req)

  if (!loopback && !authorize(req, cfg)) return sendJson(res, 401, { error: 'unauthorized' })

  if (method === 'GET' && pathname === '/overview') {
    const models = modelCatalog(cfg)
    const upstreams = Object.values(cfg.upstreams).map((up) => {
      const now = Date.now()
      const states = up.modelState ?? {}
      const cooling = (up.models ?? []).filter((m) => (states[m.id]?.cooldownUntil ?? 0) > now)
      const ok = (up.models ?? []).filter((m) => states[m.id]?.ok === true)
      return {
        id: up.id, label: up.label, template: up.template, kind: up.kind, free: !!up.free, enabled: up.enabled !== false,
        tier: up.tier ?? null,
        keyCount: up.keys.length, readyKeys: up.keys.filter((k) => !(typeof k === 'object' && k.cooldownUntil > now)).length,
        auth: up.auth, baseURL: up.baseURL, modelCount: up.models.length, discoveredAt: up.discoveredAt,
        coolingCount: cooling.length,
        okCount: ok.length,
        cooling: cooling.slice(0, 6).map((m) => ({ id: m.id, until: states[m.id].cooldownUntil, reason: states[m.id].reason ?? '' })),
        models: up.models.slice(0, 200).map((m) => ({
          id: m.id,
          ok: states[m.id]?.ok ?? null,
          lastMs: states[m.id]?.lastMs ?? 0,
          cooling: (states[m.id]?.cooldownUntil ?? 0) > now,
          until: states[m.id]?.cooldownUntil ?? 0,
        })),
      }
    })
    return sendJson(res, 200, {
      version: VERSION,
      home: paths.home,
      listen: `http://${cfg.host}:${cfg.port}`,
      requireKey: cfg.requireKey,
      clientKey: loopback ? cfg.clientKeys[0] : maskKey(cfg.clientKeys[0]),
      models,
      aliases: cfg.aliases,
      facade: {
        enabled: !!cfg.facade?.enabled,
        modelId: cfg.facade?.modelId,
        displayName: cfg.facade?.displayName,
        preferred: cfg.facade?.preferred ?? [],
      },
      memory: stickyStats(cfg),
      upstreams,
      templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, label: t.label, free: !!t.free, auth: t.auth, baseURL: t.baseURL, note: t.note ?? null })),
      usage: usageSummary(),
      routing: cfg.routing,
      dsh: cfg.dsh,
      uptimeSeconds: Math.round(process.uptime()),
    })
  }

  if (method === 'GET' && pathname === '/config') return sendJson(res, 200, publicConfig(cfg, { reveal: loopback }))

  if (method === 'GET' && pathname === '/usage') return sendJson(res, 200, { summary: usageSummary(), recent: readUsage(200) })

  if (method === 'POST' && pathname === '/upstream') {
    const body = await readBody(req)
    const id = String(body.id ?? '').trim()
    if (!id) return sendJson(res, 400, { error: '缺少 id' })
    const base = cfg.upstreams[id] ?? templateUpstream(body.template ?? 'custom')
    const patch = body.patch ?? {}
    cfg.upstreams[id] = {
      ...base,
      ...patch,
      id,
      keys: Array.isArray(patch.keys) ? patch.keys : base.keys,
      models: Array.isArray(patch.models) ? patch.models : base.models,
    }
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, upstream: id, enabled: cfg.upstreams[id].enabled !== false })
  }

  if (method === 'POST' && pathname === '/upstream/delete') {
    const body = await readBody(req)
    if (cfg.upstreams[body.id]) delete cfg.upstreams[body.id]
    persistNow(cfg)
    return sendJson(res, 200, { ok: true })
  }

  if (method === 'POST' && pathname === '/key') {
    const body = await readBody(req)
    const upstreamId = String(body.upstream ?? '').trim()
    const up = cfg.upstreams[upstreamId]
    if (!up) return sendJson(res, 404, { error: `没有上游 ${upstreamId}` })
    const values = body.values ?? (body.value ? [body.value] : [])
    const cleaned = values.map((v) => String(v).trim()).filter(Boolean)
    if (!cleaned.length) return sendJson(res, 400, { error: '缺少 key 值' })
    const existing = new Set(up.keys.map((k) => keyValue(k)))
    for (const value of cleaned) {
      if (existing.has(value)) continue
      up.keys.push({ value, label: body.label ?? null, addedAt: Date.now(), failCount: 0, cooldownUntil: 0 })
    }
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, added: cleaned.length, total: up.keys.length })
  }

  if (method === 'POST' && pathname === '/key/delete') {
    const body = await readBody(req)
    const up = cfg.upstreams[body.upstream]
    if (!up) return sendJson(res, 404, { error: '没有该上游' })
    up.keys = up.keys.filter((k) => keyValue(k) !== String(body.value ?? ''))
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, total: up.keys.length })
  }

  if (method === 'POST' && pathname === '/key/clear-cooldown') {
    const body = await readBody(req)
    const up = cfg.upstreams[body.upstream]
    if (!up) return sendJson(res, 404, { error: '没有该上游' })
    up.keys = up.keys.map((k) => (typeof k === 'object' ? { ...k, cooldownUntil: 0, failCount: 0 } : k))
    persistNow(cfg)
    return sendJson(res, 200, { ok: true })
  }

  if (method === 'POST' && pathname === '/discover') {
    const body = await readBody(req)
    const ids = body.id ? [body.id] : Object.keys(cfg.upstreams).filter((id) => cfg.upstreams[id].enabled !== false)
    const results = {}
    for (const id of ids) {
      const up = cfg.upstreams[id]
      if (!up) continue
      const models = await discoverModels(up)
      results[id] = { count: models.length }
      if (models.length) {
        up.models = models
        up.discoveredAt = Date.now()
      }
    }
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, results })
  }

  if (method === 'POST' && pathname === '/alias') {
    const body = await readBody(req)
    const name = String(body.name ?? '').trim()
    if (!name) return sendJson(res, 400, { error: '缺少 name' })
    cfg.aliases[name] = (body.targets ?? []).map((t) => String(t).trim()).filter(Boolean)
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, alias: name, targets: cfg.aliases[name] })
  }

  if (method === 'POST' && pathname === '/test') return sendJson(res, 200, await handleTest(await readBody(req)))

  if (method === 'POST' && pathname === '/apply') {
    const body = await readBody(req)
    const result = applyToClients(cfg, { targets: body.targets ?? ['dsh'] })
    return sendJson(res, 200, result)
  }

  if (method === 'POST' && pathname === '/clientkey/rotate') {
    cfg.clientKeys = [newClientKey(), ...cfg.clientKeys.slice(1)]
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, clientKey: cfg.clientKeys[0] })
  }

  if (method === 'POST' && pathname === '/settings') {
    const body = await readBody(req)
    if (body.requireKey != null) cfg.requireKey = !!body.requireKey
    if (body.host) cfg.host = String(body.host)
    if (body.port) cfg.port = Number(body.port)
    if (body.routing) cfg.routing = { ...cfg.routing, ...body.routing }
    persistNow(cfg)
    return sendJson(res, 200, { ok: true, note: 'host/port 变更需重启网关生效' })
  }

  if (method === 'GET' && pathname === '/export') {
    return sendJson(res, 200, { config: publicConfig(cfg, { reveal: true }) })
  }

  return sendJson(res, 404, { error: `未知管理接口 ${pathname}` })
}

/* ------------------------------ 请求中止 ---------------------------- */
function reqAbort(res) {
  const controller = new AbortController()
  res.on?.('close', () => controller.abort('client-close'))
  return controller.signal
}

/* ------------------------------- 入口 ------------------------------- */
export function createQaiServer({ config } = {}) {
  const cfg = config ?? loadConfig()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS' })
      return res.end()
    }
    try {
      if (url.pathname === '/health' || url.pathname === '/v1/health') {
        return sendJson(res, 200, { ok: true, version: VERSION, uptime: Math.round(process.uptime()) })
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const file = join(WEB_ROOT, 'index.html')
        if (existsSync(file)) {
          const html = readFileSync(file)
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          return res.end(html)
        }
        return sendText(res, 200, 'QuchenAI-API 运行中。管理面板缺失（web/index.html）。')
      }
      if (url.pathname.startsWith('/admin/api')) return await handleAdmin(req, res, url)

      if (url.pathname === '/v1/models' && req.method === 'GET') {
        const live = cfgNow()
        if (!authorize(req, live)) return sendJson(res, 401, errorPayload('openai', 401, { type: 'unauthorized', message: '缺少或错误的 API key' }))
        return sendJson(res, 200, { object: 'list', data: modelCatalog(live) })
      }
      if (url.pathname.startsWith('/v1/models/') && req.method === 'GET') {
        const id = decodeURIComponent(url.pathname.slice('/v1/models/'.length))
        const live = cfgNow()
        const found = modelCatalog(live).find((m) => m.id === id)
        if (!found) return sendJson(res, 404, errorPayload('openai', 404, { type: 'not_found', message: `没有模型 ${id}` }))
        return sendJson(res, 200, found)
      }
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        return await handleChatCompletions(req, res, await readBody(req))
      }
      if ((url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens') && req.method === 'POST') {
        if (url.pathname.endsWith('count_tokens')) {
          const body = await readBody(req)
          return sendJson(res, 200, { input_tokens: estimateTokens(messagesText(body.messages ?? [])) })
        }
        return await handleMessages(req, res, await readBody(req))
      }
      if (url.pathname === '/v1/responses' && req.method === 'POST') {
        // 最小 Responses API 兼容：把 input 当 messages，返回 chat 结构包一层
        const body = await readBody(req)
        const messages = Array.isArray(body.input)
          ? body.input
          : [{ role: 'user', content: String(body.input ?? body.prompt ?? '') }]
        const chat = { model: body.model, messages, max_tokens: body.max_output_tokens, stream: false }
        const fake = { method: 'POST', headers: req.headers, socket: req.socket, url: '/x', on() {} }
        const captured = { status: 200, data: null }
        const shim = {
          writeHead(status) { captured.status = status }, setHeader() {},
          end(text) { try { captured.data = JSON.parse(text) } catch { captured.data = text } },
        }
        await handleChatCompletions(fake, shim, chat)
        if (captured.status !== 200) return sendJson(res, captured.status, captured.data)
        const out = captured.data?.choices?.[0]?.message?.content ?? ''
        return sendJson(res, 200, {
          id: 'resp_' + Math.random().toString(36).slice(2, 12), object: 'response', created_at: Math.floor(Date.now() / 1000),
          model: body.model, status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: out }] }],
          usage: captured.data?.usage ?? {},
        })
      }
      if (url.pathname === '/v1/embeddings') {
        return sendJson(res, 501, errorPayload('openai', 501, { type: 'not_implemented', message: '本网关不代理 embeddings；请直接用上游' }))
      }
      return sendJson(res, 404, errorPayload('openai', 404, { type: 'not_found', message: `未知端点 ${url.pathname}` }))
    } catch (error) {
      log('服务异常', url.pathname, String(error?.stack || error))
      if (!res.headersSent) return sendJson(res, 500, errorPayload(url.pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai', 500, { type: 'internal_error', message: String(error?.message || error) }))
      try { res.end() } catch { /* 忽略 */ }
    }
  })
  server.on('clientError', (_err, socket) => { try { socket.destroy() } catch { /* 忽略 */ } })
  return { server, config: cfg }
}

export async function startQaiServer(opts = {}) {
  ensureHome()
  const cfg = opts.config ?? loadConfig()
  const { server } = createQaiServer({ config: cfg })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(opts.port ?? cfg.port), opts.host ?? cfg.host, () => resolve())
  })
  cfg.stats = { ...(cfg.stats ?? {}), startedAt: Date.now() }
  persistNow(cfg)
  const addr = server.address()
  const url = `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${addr.port}`

  // 额度再生守护：后台把冷却到期的模型重新试活，全程无需人工
  let reviver = null
  if (cfg.routing?.reviver !== false) {
    const { createQuotaReviver } = await import('./reviver.mjs')
    reviver = createQuotaReviver({
      intervalMs: Number(cfg.routing?.reviverIntervalMs ?? 60000),
      batch: Number(cfg.routing?.reviverBatch ?? 6),
      timeoutMs: Number(cfg.routing?.reviverTimeoutMs ?? 20000),
    })
    reviver.start()
    server.on('close', () => reviver.stop())
  }

  log(`QuchenAI-API v${VERSION} 已启动 ${url}`, `面板 ${url}/`)
  return { server, url, config: cfg, reviver }
}
