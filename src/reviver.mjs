/**
 * 额度再生守护：后台周期性把「冷却中的模型」重新试一次，
 * 一旦额度恢复就自动解除冷却并记录延迟，让池子自己长回来 —— 用户无需手动点任何东西。
 *
 * 策略：
 *   - 每 intervalMs 扫一遍冷却已到期的模型（不是所有模型，省流量）
 *   - 每组最多 batch 个，避免把上游打出限流
 *   - 成功 → 解除冷却、记录 lastMs；失败 → 按错误类型再延冷却
 *   - 另外低频「补探」：对上游列表里出现过但池里没有的模型做一次机会性试探
 */
import { loadConfig, saveConfig, log } from '../src/core.mjs'
import { callUpstream, modelCooldownFor, modelStateOf, setModelState } from '../src/gateway.mjs'

const PROBE_BODY = {
  messages: [{ role: 'user', content: '只回复两个字：成功' }],
  max_tokens: 200,
  stream: false,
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

      for (const item of work) {
        const live = loadConfig()
        const up = live.upstreams[item.upId]
        if (!up || up.enabled === false) continue
        const r = await tryOne(live, item.upId, item.modelId, timeoutMs)
        if (r.skipped) continue
        if (r.ok) {
          setModelState(up, item.modelId, { ok: true, failCount: 0, cooldownUntil: 0, lastOkAt: Date.now(), reason: '' })
          saveConfig(live)
          stats.revivals++
          log('额度再生', `${item.upId}/${item.modelId} 已恢复`)
        } else {
          const cool = r.soft ? 6 * 60 * 1000 : modelCooldownFor(r.status, r.retryAfter) || 10 * 60 * 1000
          setModelState(up, item.modelId, {
            ok: false,
            failCount: (modelStateOf(up, item.modelId).failCount ?? 0) + 1,
            cooldownUntil: Date.now() + cool,
            reason: `恢复探测失败 HTTP ${r.status ?? 0}`,
          })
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
