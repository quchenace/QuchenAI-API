/**
 * 验证「额度耗尽自动切换」：模拟某模型 402 配额耗尽 → 网关应立刻换同源其他模型，
 * 且只冷却那一个模型，不连累上游；冷却期过后再生守护能把它试活。
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.QUCHENAI_HOME = mkdtempSync(join(tmpdir(), 'qai-quota-'))

const { loadConfig, saveConfig, templateUpstream } = await import('../src/core.mjs')
const { startQaiServer, cfgNow } = await import('../src/server.mjs')

const hits = []

/** 假上游：m1 永远 402（配额耗尽），m2 正常，m3 永远 429。 */
function mock(handler) {
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = body ? JSON.parse(body) : {}
    hits.push({ url: req.url, model: parsed.model })
    handler(parsed, res)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })))
}

const provider = async (body, res) => {
  const model = body.model
  if (model === 'm-quota-dead') {
    res.writeHead(402, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ status: 402, success: false, error: { code: 'FREE_LIMIT', message: 'Free limit reached' } }))
  }
  if (model === 'm-ratelimit') {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' })
    return res.end(JSON.stringify({ error: { message: 'rate limit' } }))
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    id: 'mock', object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: `来自 ${model}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 5 },
  }))
}

const up = await mock(provider)
const cfg = loadConfig()
cfg.upstreams = {
  fake: {
    ...templateUpstream('custom'), id: 'fake', enabled: true, auth: 'none',
    baseURL: `http://127.0.0.1:${up.port}/v1`, modelsURL: null,
    models: [
      { id: 'm-quota-dead', name: 'dead' },
      { id: 'm-ratelimit', name: 'limited' },
      { id: 'm-good-a', name: 'good a' },
      { id: 'm-good-b', name: 'good b' },
    ],
    keys: [],
  },
}
cfg.aliases = { 'test': ['auto'], 'auto': ['auto'], 'qai-auto': ['auto'] }
cfg.routing = { ...cfg.routing, maxAttempts: 12, reviver: false }
saveConfig(cfg)

const { server, url } = await startQaiServer({ config: loadConfig(), port: 0, host: '127.0.0.1' })
const key = loadConfig().clientKeys[0]
const H = { 'content-type': 'application/json', authorization: `Bearer ${key}` }
const results = []
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }

async function ask(model = 'test') {
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 }),
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, provider: res.headers.get('x-qai-provider'), model: res.headers.get('x-qai-model'), content: json.choices?.[0]?.message?.content ?? '' }
}

try {
  // 1. 第一次请求：应跳过 402/429，落到能跑的模型
  const r1 = await ask()
  check('跳过额度耗尽与限流的模型', r1.status === 200 && /m-good/.test(r1.content), `provider=${r1.provider} model=${r1.model} content=${r1.content}`)

  // 2. 检查模型级冷却是否只掐死那两个，没连累上游（读共享实例，与网关同一份状态）
  const after = cfgNow()
  const states = after.upstreams.fake.modelState ?? {}
  const deadCool = (states['m-quota-dead']?.cooldownUntil ?? 0) > Date.now()
  const limitCool = (states['m-ratelimit']?.cooldownUntil ?? 0) > Date.now()
  const upHealthCool = (after.upstreams.fake.health?.cooldownUntil ?? 0) > Date.now()
  check('模型级冷却生效', deadCool && limitCool, `dead=${deadCool} limited=${limitCool}`)
  check('上游未被连累', !upHealthCool, `上游冷却=${upHealthCool}（应为 false，否则整个来源被拉黑）`)

  // 3. 第二次请求：已知死模型应被秒跳，不再重复撞
  const before = hits.filter((h) => h.model === 'm-quota-dead').length
  const r2 = await ask()
  const after2 = hits.filter((h) => h.model === 'm-quota-dead').length
  check('死模型第二次被秒跳', r2.status === 200 && after2 === before, `对 m-quota-dead 新增请求=${after2 - before}（应为 0）`)

  // 4. 全部死掉时：应排队等待而不是立刻报错
  const cfgAllDead = loadConfig()
  cfgAllDead.upstreams.fake.models = [
    { id: 'm-quota-dead', name: 'dead' },
    { id: 'm-ratelimit', name: 'limited' },
  ]
  for (const m of cfgAllDead.upstreams.fake.models) {
    cfgAllDead.upstreams.fake.modelState = { ...cfgAllDead.upstreams.fake.modelState, [m.id]: { ok: false, cooldownUntil: Date.now() + 30000, failCount: 1 } }
  }
  saveConfig(cfgAllDead)
  const t0 = Date.now()
  const r3 = await ask()
  check('全死时给出可读诊断', r3.status === 502 || r3.status === 503, `${r3.status}，耗时 ${Date.now() - t0}ms`)

  // 5. 再生守护：把冷却清掉后应重新试活（注意恢复被第 4 步裁掉的模型）
  const cfgRevive = loadConfig()
  cfgRevive.upstreams.fake.models = [
    { id: 'm-quota-dead', name: 'dead' },
    { id: 'm-ratelimit', name: 'limited' },
    { id: 'm-good-a', name: 'good a' },
    { id: 'm-good-b', name: 'good b' },
  ]
  cfgRevive.upstreams.fake.modelState = {}
  cfgRevive.routing = { ...cfgRevive.routing, reviver: true, reviverIntervalMs: 999999 }
  saveConfig(cfgRevive)
  const { createQuotaReviver } = await import('../src/reviver.mjs')
  const reviver = createQuotaReviver({ intervalMs: 999999, batch: 4, timeoutMs: 10000 })
  await reviver.round()
  const revived = loadConfig().upstreams.fake.modelState ?? {}
  const goodOk = revived['m-good-a']?.ok === true
  const deadStill = (revived['m-quota-dead']?.cooldownUntil ?? 0) > Date.now()
  check('再生守护能试活好模型', goodOk, `m-good-a.ok=${goodOk}`)
  check('再生守护仍判死坏模型', deadStill, `m-quota-dead 仍在冷却=${deadStill}`)
  check('再生守护统计', reviver.stats.revivals > 0, `复活 ${reviver.stats.revivals} 个，仍死 ${reviver.stats.stillDead} 个`)
} catch (error) {
  check('异常', false, String(error?.stack || error))
} finally {
  await new Promise((r) => server.close(r))
  await new Promise((r) => up.server.close(r))
  try { rmSync(process.env.QUCHENAI_HOME, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

const failed = results.filter((r) => !r.ok).length
console.log('\n' + (failed ? `${failed} 项失败` : '全部通过'))
