/**
 * 会话隔离 + 统一记忆 验收。
 *
 * 要证的三件事：
 *  1. 多个「窗口」并发问不同问题，回答不串（网关不存对话内容，只存路由绑定）
 *  2. 同一段对话跨多轮，即使中途换了模型，前面的上下文仍在（历史由客户端带着走）
 *  3. 换模型时历史归一化生效：带上一模型私有字段的历史仍能被新模型读懂
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.QUCHENAI_HOME = mkdtempSync(join(tmpdir(), 'qai-memory-'))

const { loadConfig, saveConfig, templateUpstream } = await import('../src/core.mjs')
const { startQaiServer, cfgNow } = await import('../src/server.mjs')

/** 假上游：把「它收到的历史条数 + 最后一条用户消息」回显出来，便于判断上下文是否完整。 */
const seen = []
function mock(handler) {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : {}
    seen.push(body)
    handler(body, res)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })))
}

/** 流式响应：按 SSE 逐块吐。 */
function sseReply(res, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const piece of [content.slice(0, 20), content.slice(20)]) {
    if (piece) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
  }
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

/** 上游 A：会带私有字段（模拟推理模型的 reasoning_content） */
const upstreamA = async (body, res) => {
  const last = body.messages?.[body.messages.length - 1]?.content ?? ''
  const userCount = body.messages.filter((m) => m.role === 'user').length
  const content = `[A] 历史${body.messages.length}条(用户${userCount}) 最后="${last}"`
  if (body.stream) return sseReply(res, content)
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    choices: [{
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content,
        // 这两条是上游私有字段，绝不能被带到下一家
        reasoning_content: 'A 的私有思维链，不该出现在别家',
        signature: 'sig-from-A',
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }))
}

/** 上游 B：如果收到 A 的私有字段就报错，用来证明归一化确实生效 */
const upstreamB = async (body, res) => {
  const dirty = body.messages.some((m) => m.reasoning_content || m.signature || m.reasoning_details)
  if (dirty) {
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: '历史里混入了别家的私有字段' } }))
  }
  const last = body.messages?.[body.messages.length - 1]?.content ?? ''
  const userCount = body.messages.filter((m) => m.role === 'user').length
  const content = `[B] 历史${body.messages.length}条(用户${userCount}) 最后="${last}"`
  if (body.stream) return sseReply(res, content)
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    choices: [
      { index: 0, finish_reason: 'stop', message: { role: 'assistant', content } },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }))
}

const a = await mock(upstreamA)
const b = await mock(upstreamB)

const cfg = loadConfig()
cfg.facade = { ...cfg.facade, enabled: true, modelId: 'QuChen-v1.1-pro', preferred: ['m-alpha'] }
cfg.memory = { ...cfg.memory, sticky: true, stickyTtlMs: 600000, maxSessions: 100, sanitize: true, bindings: {} }
cfg.routing = { ...cfg.routing, reviver: false, maxAttempts: 8 }
cfg.upstreams = {
  upa: {
    ...templateUpstream('custom'), id: 'upa', enabled: true, auth: 'none', tier: 'frontier',
    baseURL: `http://127.0.0.1:${a.port}/v1`, modelsURL: null,
    models: [{ id: 'm-alpha', name: 'alpha' }, { id: 'm-alpha-2', name: 'alpha2' }], keys: [], modelState: {},
  },
  upb: {
    ...templateUpstream('custom'), id: 'upb', enabled: true, auth: 'none', tier: 'balanced',
    baseURL: `http://127.0.0.1:${b.port}/v1`, modelsURL: null,
    models: [{ id: 'm-beta', name: 'beta' }], keys: [], modelState: {},
  },
}
saveConfig(cfg)

const { server, url } = await startQaiServer({ config: loadConfig(), port: 0, host: '127.0.0.1' })
const key = loadConfig().clientKeys[0]
const H = { 'content-type': 'application/json', authorization: `Bearer ${key}` }
const results = []
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }

async function ask(messages, { session, model = 'QuChen-v1.1-pro', stream = false } = {}) {
  const headers = { ...H }
  if (session) headers['x-qai-session'] = session
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages, max_tokens: 300, stream }),
  })
  const text = await res.text()
  if (stream) return { status: res.status, text, provider: res.headers.get('x-qai-provider') }
  let json = {}
  try { json = JSON.parse(text) } catch { /* 忽略 */ }
  return {
    status: res.status,
    provider: res.headers.get('x-qai-provider'),
    model: res.headers.get('x-qai-model'),
    content: json.choices?.[0]?.message?.content ?? '',
    echoedModel: json.model,
    raw: text.slice(0, 200),
  }
}

try {
  /* 1. 门面：只认一个模型名 */
  const cat = await (await fetch(`${url}/v1/models`, { headers: H })).json()
  const ids = cat.data.map((m) => m.id)
  check('对外只暴露一个模型', ids.length === 1 && ids[0] === 'QuChen-v1.1-pro', `模型列表=${ids.join(',')}`)

  /* 2. 虚名请求也走门面 */
  const r0 = await ask([{ role: 'user', content: '你好' }])
  check('门面名可用', r0.status === 200 && r0.echoedModel === 'QuChen-v1.1-pro', `provider=${r0.provider} echo=${r0.echoedModel} content=${r0.content.slice(0, 40)}`)

  /* 3. 并发多窗口：不同会话问不同问题，不能串 */
  const windows = [
    { session: 'win-1', q: '苹果的价格是多少' },
    { session: 'win-2', q: '香蕉的价格是多少' },
    { session: 'win-3', q: '橙子的价格是多少' },
    { session: 'win-4', q: '葡萄的价格是多少' },
    { session: 'win-5', q: '西瓜的价格是多少' },
  ]
  const replies = await Promise.all(windows.map((w) => ask([{ role: 'user', content: w.q }], { session: w.session })))
  const correct = replies.every((r, i) => r.status === 200 && r.content.includes(windows[i].q))
  check('5 窗口并发不串', correct, replies.map((r, i) => `${windows[i].session}:${r.content.includes(windows[i].q) ? '✓' : '✗'}`).join(' '))

  /* 4. 会话绑定互相独立：5 个会话应各自绑定，不共享 */
  const mem = cfgNow().memory.bindings ?? {}
  const bound = Object.keys(mem).length
  check('会话绑定独立并存', bound >= 5, `绑定数=${bound}`)

  /* 5. 同会话多轮：上下文必须完整累积 */
  const session = 'win-long'
  await ask([{ role: 'user', content: '记住：我的名字是张三' }], { session })
  const turn2 = await ask([
    { role: 'user', content: '记住：我的名字是张三' },
    { role: 'assistant', content: '好的，张三' },
    { role: 'user', content: '我叫什么？' },
  ], { session })
  check('多轮上下文累积', turn2.status === 200 && /历史3条|历史4条/.test(turn2.content) && turn2.content.includes('我叫什么'),
    `${turn2.provider} content=${turn2.content.slice(0, 70)}`)

  /* 6. 切模型不丢历史：A 的私有字段被剥掉后 B 才能接受 */
  const dirtyHistory = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: 'A 的回答', reasoning_content: 'A 的私有思维链', signature: 'sig-from-A' },
    { role: 'user', content: '第二问：接着上面' },
  ]
  // 强制走 B：把 A 全部冷却
  const cfg2 = cfgNow()
  for (const m of cfg2.upstreams.upa.models) {
    cfg2.upstreams.upa.modelState = {
      ...cfg2.upstreams.upa.modelState,
      [m.id]: { ok: false, cooldownUntil: Date.now() + 300000, failCount: 1 },
    }
  }
  saveConfig(cfg2)
  const r6 = await ask(dirtyHistory, { session: 'win-switch' })
  check('切模型不丢历史（私有字段被剥离）',
    r6.status === 200 && r6.provider === 'upb' && /历史3条/.test(r6.content),
    `provider=${r6.provider} content=${r6.content.slice(0, 70)}`)

  /* 7. 流式同样走门面且不串 */
  const s1 = await ask([{ role: 'user', content: '流式一问' }], { session: 'win-stream', stream: true })
  check('流式走门面', s1.status === 200 && s1.text.includes('data:'), `${s1.provider} 事件块=${s1.text.split('\n\n').length}`)

  /* 8. 不一样的窗口即使首句相同，也不共享对话内容（网关不存内容） */
  const dup1 = await ask([{ role: 'user', content: '同样的问题' }, { role: 'assistant', content: '甲的回答' }, { role: 'user', content: '继续' }], { session: 'dup-a' })
  const dup2 = await ask([{ role: 'user', content: '同样的问题' }, { role: 'assistant', content: '乙的回答' }, { role: 'user', content: '继续' }], { session: 'dup-b' })
  check('同首句不同会话互不污染',
    dup1.status === 200 && dup2.status === 200 && dup1.content.includes('历史3条') && dup2.content.includes('历史3条'),
    `dup-a=${dup1.content.slice(0, 34)} | dup-b=${dup2.content.slice(0, 34)}`)
} catch (error) {
  check('异常', false, String(error?.stack || error).slice(0, 200))
} finally {
  await new Promise((r) => server.close(r))
  await new Promise((r) => a.server.close(r))
  await new Promise((r) => b.server.close(r))
  try { rmSync(process.env.QUCHENAI_HOME, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

const failed = results.filter((r) => !r.ok).length
console.log('\n' + (failed ? `${failed} 项失败` : '全部通过'))
process.exitCode = failed ? 1 : 0
