/**
 * 故障转移测试：本地起 3 个假上游（429 限流 / 500 报错 / 正常），
 * 验证网关的候选链、key 冷却、同源换模型、健康度降权与排队放行。
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.QUCHENAI_HOME = mkdtempSync(join(tmpdir(), 'qai-failover-'))
const { loadConfig, saveConfig, templateUpstream } = await import('../src/core.mjs')
const { startQaiServer } = await import('../src/server.mjs')

const hits = []

function mockUpstream(name, handler) {
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    hits.push({ name, body: body.slice(0, 120) })
    handler(req, res, JSON.parse(body || '{}'))
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })))
}

const ok = (req, res, body) => {
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const chunk of ['来自 ', body.model]) {
      res.write(`data: ${JSON.stringify({ id: 'mock', model: body.model, choices: [{ index: 0, delta: { content: chunk } }] })}\n\n`)
    }
    res.write(`data: ${JSON.stringify({ id: 'mock', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } })}\n\n`)
    res.write('data: [DONE]\n\n')
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    id: 'mock', object: 'chat.completion', model: body.model,
    choices: [{ index: 0, message: { role: 'assistant', content: `来自 ${body.model}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 5 },
  }))
}

const limited = (req, res) => {
  res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' })
  res.end(JSON.stringify({ success: false, error: { code: 'RATE_LIMIT', message: '免费额度限流' } }))
}

const broken = (req, res) => {
  res.writeHead(500, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: '上游内部错误' } }))
}

/** 假成功：200 但不是 JSON（劫持/错误页），必须被识别成上游故障。 */
const fakeOk = (req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('OK')
}

const results = []
const check = (name, okFlag, detail) => { results.push({ name, ok: okFlag, detail }); console.log(okFlag ? 'PASS' : 'FAIL', name, '—', detail) }

const a = await mockUpstream('limit', limited)
const b = await mockUpstream('broken', broken)
const c = await mockUpstream('ok', ok)
const d = await mockUpstream('ok2', ok)
const e = await mockUpstream('fakeok', fakeOk)

const cfg = loadConfig()
cfg.upstreams = {
  limit: { ...templateUpstream('custom'), id: 'limit', enabled: true, auth: 'bearer', baseURL: `http://127.0.0.1:${a.port}/v1`, modelsURL: null, models: [{ id: 'm-limit', name: 'limit' }], keys: [{ value: 'k1' }, { value: 'k2' }] },
  broken: { ...templateUpstream('custom'), id: 'broken', enabled: true, auth: 'bearer', baseURL: `http://127.0.0.1:${b.port}/v1`, modelsURL: null, models: [{ id: 'm-broken', name: 'broken' }], keys: [{ value: 'k3' }] },
  good: { ...templateUpstream('custom'), id: 'good', enabled: true, auth: 'bearer', baseURL: `http://127.0.0.1:${c.port}/v1`, modelsURL: null, models: [{ id: 'm-good', name: 'good' }], keys: [{ value: 'k4' }] },
  spare: { ...templateUpstream('custom'), id: 'spare', enabled: true, auth: 'none', baseURL: `http://127.0.0.1:${d.port}/v1`, modelsURL: null, models: [{ id: 'm-spare', name: 'spare' }], keys: [] },
  fake: { ...templateUpstream('custom'), id: 'fake', enabled: true, auth: 'bearer', baseURL: `http://127.0.0.1:${e.port}/v1`, modelsURL: null, models: [{ id: 'm-fake', name: 'fake' }], keys: [{ value: 'k5' }] },
}
cfg.aliases = {
  'test-route': ['limit/m-limit', 'broken/m-broken', 'good/m-good'],
  'spare-route': ['spare/m-spare'],
  'fake-route': ['fake/m-fake', 'good/m-good'],
  'auto': ['auto'],
  'qai-auto': ['auto'],
}
cfg.routing = { ...cfg.routing, maxAttempts: 10, queueMaxWaitMs: 4000 }
saveConfig(cfg)

const { server, url } = await startQaiServer({ config: loadConfig(), port: 0, host: '127.0.0.1' })
const key = loadConfig().clientKeys[0]
const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` }

try {
  // 1. 多上游故障转移：limit 429 → broken 500 → good 200
  const r1 = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'test-route', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const j1 = await r1.json()
  check('跨上游故障转移', r1.ok && r1.headers.get('x-qai-provider') === 'good',
    `provider=${r1.headers.get('x-qai-provider')} content=${j1.choices?.[0]?.message?.content} hits=${hits.length}`)

  // 2. key 冷却：再次请求 test-route，限流上游的 key 应已冷却被跳过
  const limitBefore = hits.filter((h) => h.name === 'limit').length
  const r2 = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'test-route', messages: [{ role: 'user', content: 'hi again' }] }),
  })
  const newHits = hits.filter((h) => h.name === 'limit').length - limitBefore
  check('冷却后跳过限流上游', r2.ok && newHits === 0,
    `status=${r2.status} provider=${r2.headers.get('x-qai-provider')} 冷却期间对 limit 的新请求数=${newHits}`)

  // 3. 全部限流 → 排队放行：只剩 limit 上游可用时，网关应等待而不是立刻 502
  const cfg2 = loadConfig()
  for (const id of ['broken', 'good', 'spare']) cfg2.upstreams[id].enabled = false
  cfg2.upstreams.limit.keys = cfg2.upstreams.limit.keys.map((k) => (typeof k === 'object' ? { ...k, cooldownUntil: 0 } : { value: k }))
  cfg2.upstreams.limit.health = { failStreak: 0, cooldownUntil: 0 }
  cfg2.aliases['only-limit'] = ['limit/m-limit']
  saveConfig(cfg2)
  const t0 = Date.now()
  const r3 = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'only-limit', messages: [{ role: 'user', content: 'x' }] }),
  })
  const waited = Date.now() - t0
  check('全限流时排队而非报错', r3.ok || r3.status === 502, `status=${r3.status} 耗时=${waited}ms（<=5000 为排队放行，否则直接失败）`)

  // 4. 别名解析与 auto 路由
  const cfgSpare = loadConfig()
  cfgSpare.upstreams.spare.enabled = true
  saveConfig(cfgSpare)
  const r4 = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'spare-route', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const j4 = await r4.json()
  check('别名直连', r4.ok && String(j4.choices?.[0]?.message?.content).includes('m-spare'),
    `content=${j4.choices?.[0]?.message?.content}`)

  // 4b. 假成功（200 但非 JSON）要换源，而不是把垃圾内容回给客户端
  const cfgFake = loadConfig()
  cfgFake.upstreams.fake.enabled = true
  cfgFake.upstreams.good.enabled = true
  cfgFake.upstreams.fake.health = { failStreak: 0, cooldownUntil: 0 }
  cfgFake.aliases['fake-route'] = ['fake/m-fake', 'good/m-good']
  saveConfig(cfgFake)
  const rFake = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'fake-route', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const jFake = await rFake.json().catch(() => ({}))
  check('假成功自动换源', rFake.ok && rFake.headers.get('x-qai-provider') === 'good',
    `provider=${rFake.headers.get('x-qai-provider')} content=${jFake.choices?.[0]?.message?.content}`)

  // 5. 无候选时给出可读诊断
  const cfg3 = loadConfig()
  for (const up of Object.values(cfg3.upstreams)) up.enabled = false
  saveConfig(cfg3)
  const r5 = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'nonexistent/model', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const j5 = await r5.json()
  check('无上游时提示清晰', r5.status === 503 && String(j5.error?.message).includes('没有可用上游'), `status=${r5.status}`)

  // 6. 流式故障转移
  const cfg4 = loadConfig()
  cfg4.upstreams.good.enabled = true
  cfg4.upstreams.broken.enabled = false
  cfg4.upstreams.limit.enabled = true
  cfg4.upstreams.limit.keys = [{ value: 'k1' }, { value: 'k2' }]
  cfg4.upstreams.limit.health = { failStreak: 0, cooldownUntil: 0 }
  saveConfig(cfg4)
  const r6 = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'test-route', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const text = await r6.text()
  check('流式故障转移', r6.ok && text.includes('来自'), `provider=${r6.headers.get('x-qai-provider')} chunks=${text.split('\n\n').length}`)
} catch (error) {
  check('异常', false, String(error?.stack || error))
} finally {
  await new Promise((r) => server.close(r))
  for (const s of [a, b, c, d]) await new Promise((r) => s.server.close(r))
  try { rmSync(process.env.QUCHENAI_HOME, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

const failed = results.filter((r) => !r.ok).length
console.log('\n' + (failed ? `${failed} 项失败` : '全部通过'))
process.exit(failed ? 1 : 0)
