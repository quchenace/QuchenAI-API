/**
 * 额度再生守护：后台周期性把「冷却中的模型」重新试一次，
 * 一旦额度恢复就自动解除冷却并记录延迟，让池子自己长回来 —— 用户无需手动点任何东西。
 *
 * 策略：
 *   - 每 intervalMs 扫一遍冷却已到期的模型（不是所有模型，省流量）
 *   - 每组最多 batch 个，避免把上游打出限流
 *   - **按上游退避**：同一上游连续 429 达到 2 次就整轮跳过它，
 *     并暂停 10 分钟。否则守护自己的探测会不断刷新上游的限速窗口，
 *     让本该恢复的来源永远恢复不了（实测踩过的坑）
 *   - 成功 → 解除冷却、记录 lastMs；失败 → 按错误类型再延冷却
 */
import { loadConfig, saveConfig, log } from '../src/core.mjs'
import { callUpstream, modelCooldownFor, modelStateOf, setModelState } from '../src/gateway.mjs'

const PROBE_BODY = {
  messages: [{ role: 'user', content: '只回复两个字：成功' }],
  max_tokens: 200,
  stream: false,
}

/** 单上游连续限流阈值与暂停时长。 */
const LIMIT_STREAK_LIMIT = 2
const UPSTREAM_PAUSE_MS = 10 * 60 * 1000

/** 把某上游标为「再生探测暂停」，并落盘。 */
function pauseAndSkip(cfg, up, upId, count) {
  up.health = { failStreak: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0, ...(up.health ?? {}), reviverPauseUntil: Date.now() + UPSTREAM_PAUSE_MS }
  saveConfig(cfg)
  log('再生退避', `${upId} 连续 ${count} 次限流，暂停探测 ${UPSTREAM_PAUSE_MS / 60000} 分钟`)
}

/** 对单个 (上游, 模型) 做一次真实调用。 */
async function tryOne(cfg, upstreamId, modelId, timeoutMs) {
  const up = cfg.upstreams[upstreamId]
  if (!up || up.enabled === false) return { ok: false, skipped: true }
  const candidate = { upstreamId, model: modelId, upstream: up }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort('probe-timeout'), timeoutMs)
  try {
    const keys = up.keys?.length ? up.keys.filter((k) => !(typeof k === 'object' && k.cooldownUntil > Date.now())) : [null]
    const key = keys[0] ?? null
    const { res, cleanup } = await callUpstream({ cfg, candidate, body: PROBE_BODY, key, signal: controller.signal })
    const text = await res.text().catch(() => '')
    cleanup?.()
    if (!res.ok) {
      return { ok: false, status: res.status, detail: text.slice(0, 120).replace(/\s+/g, ' '), retryAfter: res.headers?.get('retry-after') ?? null }
    }
    let json = null
    try { json = JSON.parse(text) } catch { return { ok: false, status: 200, detail: '非 JSON' } }
    const msg = json?.choices?.[0]?.message ?? {}
    const content = typeof msg.content === 'string' ? msg.content.trim() : ''
    if (content.length === 0 && (msg.tool_calls?.length ?? 0) === 0) {
      return { ok: false, status: 200, detail: '空回复', soft: true }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, status: 0, detail: String(error?.message || error).slice(0, 90) }
  } finally { clearTimeout(timer) }
}

export function createQuotaReviver({ intervalMs = 60000, batch = 6, timeoutMs = 20000 } = {}) {
  let timer = null
  let running = false
  const stats = { rounds: 0, revivals: 0, stillDead: 0, lastRunAt: 0 }

  async function round() {
    if (running) return
    running = true
    stats.rounds++
    stats.lastRunAt = Date.now()
    try {
      const cfg = loadConfig()
      const now = Date.now()
      // 1) 冷却已到期的模型：到期即视为可再试
      const due = []
      for (const [upId, up] of Object.entries(cfg.upstreams)) {
        if (up.enabled === false) continue
        for (const m of up.models ?? []) {
          const st = modelStateOf(up, m.id)
          if (st.cooldownUntil > 0 && st.cooldownUntil <= now) due.push({ upId, modelId: m.id, st })
        }
      }
      // 2) 池里完全没试过的模型也机会性补探
      const untried = []
      for (const [upId, up] of Object.entries(cfg.upstreams)) {
        if (up.enabled === false) continue
        for (const m of up.models ?? []) {
          const st = modelStateOf(up, m.id)
          if (st.ok === null && st.cooldownUntil === 0) untried.push({ upId, modelId: m.id })
        }
      }
      const work = [...due.slice(0, batch), ...untried.slice(0, Math.max(0, batch - due.length))]

      // 每轮内的上游限流计数
      const streak = {}
      const logged = {}
      // 本轮开始前的暂停快照：只认这些。本轮里新写的暂停是给下一轮用的，
      // 否则一个模型限流会把同源其它还能用的模型一起饿死（实测踩过的坑）。
      const pausedAtStart = {}
      for (const [upId, up] of Object.entries(cfg.upstreams)) {
        if ((up.health?.reviverPauseUntil ?? 0) > now) pausedAtStart[upId] = true
      }
      const paused = (upId) => pausedAtStart[upId] === true

      for (const item of work) {
        const live = loadConfig()
        const up = live.upstreams[item.upId]
        if (!up || up.enabled === false) continue
        if (paused(item.upId)) continue
        const r = await tryOne(live, item.upId, item.modelId, timeoutMs)
        if (r.skipped) continue
        if (r.ok) {
          setModelState(up, item.modelId, { ok: true, failCount: 0, cooldownUntil: 0, lastOkAt: Date.now(), reason: '' })
          up.health = { failStreak: 0, lastOkAt: Date.now(), cooldownUntil: 0, reviverPauseUntil: 0, lastFailAt: 0 }
          saveConfig(live)
          stats.revivals++
          log('额度再生', `${item.upId}/${item.modelId} 已恢复`)
        } else {
          const limited = r.status === 402 || r.status === 429
          streak[item.upId] = limited ? (streak[item.upId] ?? 0) + 1 : 0
          const cool = r.soft ? 6 * 60 * 1000 : modelCooldownFor(r.status, r.retryAfter) || 10 * 60 * 1000
          setModelState(up, item.modelId, {
            ok: false,
            failCount: (modelStateOf(up, item.modelId).failCount ?? 0) + 1,
            cooldownUntil: Date.now() + cool,
            reason: `恢复探测失败 HTTP ${r.status ?? 0}`,
          })
          // 同一上游连续限流 → 给「下一轮」打暂停标记，但本轮仍继续试它的其它模型：
          // 限流常常只发生在个别模型上，跳过整轮会把同源还能用的模型白白饿死。
          if (streak[item.upId] >= LIMIT_STREAK_LIMIT) {
            up.health = { failStreak: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0, ...(up.health ?? {}), reviverPauseUntil: Date.now() + UPSTREAM_PAUSE_MS }
            if (!logged[item.upId]) {
              logged[item.upId] = true
              log('再生退避', `${item.upId} 连续 ${streak[item.upId]} 次限流，下一轮暂停探测 ${UPSTREAM_PAUSE_MS / 60000} 分钟`)
            }
          }
          saveConfig(live)
          stats.stillDead++
        }
      }
    } catch (error) {
      log('额度再生异常', String(error?.message || error))
    } finally { running = false }
  }

  return {
    start() {
      if (timer) return
      timer = setInterval(() => { round().catch(() => {}) }, intervalMs)
      timer.unref?.()
      log('额度再生守护已启动', `每 ${Math.round(intervalMs / 1000)}s 巡检，每轮最多 ${batch} 个`)
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null }
    },
    round,
    stats,
  }
}
