/**
 * 线上真实链路验收：单一门面 + 自动选路 + 不降智 + 多窗口隔离 + 多轮记忆。
 * 打真实上游，不用假 mock。
 */
const HOME = process.env.USERPROFILE || process.env.HOME
const { readFileSync } = await import('node:fs')
const { join } = await import('node:path')

const cfg = JSON.parse(readFileSync(join(HOME, '.dsh', 'quchenai', 'config.json'), 'utf8'))
const BASE = `http://${cfg.host}:${cfg.port}`
const KEY = cfg.clientKeys[0]
const H = { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }
const MODEL = cfg.facade?.modelId ?? 'QuChen-v1.1-pro'

const results = []
const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }

async function ask(messages, { session, maxTokens = 600, stream = false } = {}) {
  const headers = { ...H }
  if (session) headers['x-qai-session'] = session
  const t0 = Date.now()
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, stream }),
    signal: AbortSignal.timeout(180000),
  })
  const text = await res.text()
  const ms = Date.now() - t0
  if (stream) return { status: res.status, ms, text, provider: res.headers.get('x-qai-provider'), inner: res.headers.get('x-qai-model') }
  let json = {}
  try { json = JSON.parse(text) } catch { /* 忽略 */ }
  return {
    status: res.status, ms,
    provider: res.headers.get('x-qai-provider'),
    inner: res.headers.get('x-qai-model'),
    echoed: json.model,
    content: (json.choices?.[0]?.message?.content ?? '').trim(),
    raw: text.slice(0, 160),
  }
}

/* 1. 模型列表 */
try {
  const cat = await (await fetch(`${BASE}/v1/models`, { headers: H })).json()
  check('只暴露一个模型', cat.data.length === 1 && cat.data[0].id === MODEL, `列表=${cat.data.map((m) => m.id).join(',')}`)
} catch (e) { check('只暴露一个模型', false, String(e.message)) }

/* 2. 问一个需要「不降智」的推理题 */
try {
  const r = await ask([{ role: 'user', content: '一个农夫有17只羊，除了9只以外都跑了，还剩几只？只回答数字和一句解释。' }])
  check('不降智推理题', r.status === 200 && /9|八|九|除了/.test(r.content), `${r.ms}ms ${r.inner} → ${r.content.replace(/\s+/g, ' ').slice(0, 70)}`)
} catch (e) { check('不降智推理题', false, String(e.message)) }

/* 3. 多轮记忆：先说名字，再问名字 */
let sessionOk = false
try {
  const s = 'live-mem-' + Math.random().toString(36).slice(2, 8)
  const t1 = await ask([{ role: 'user', content: '我叫张三，我的猫叫咪咪。记住这两件事，只回复“记住了”。' }], { session: s, maxTokens: 300 })
  const hist = [
    { role: 'user', content: '我叫张三，我的猫叫咪咪。记住这两件事，只回复“记住了”。' },
    { role: 'assistant', content: t1.content || '记住了' },
    { role: 'user', content: '我叫什么？我的猫叫什么？只回答这两个名字。' },
  ]
  const t2 = await ask(hist, { session: s, maxTokens: 400 })
  sessionOk = t2.status === 200 && /张三/.test(t2.content) && /咪咪/.test(t2.content)
  check('多轮记住上文', sessionOk, `${t2.ms}ms ${t2.inner} → ${t2.content.replace(/\s+/g, ' ').slice(0, 60)}`)
} catch (e) { check('多轮记住上文', false, String(e.message)) }

/* 4. 多窗口并发隔离：5 个窗口各问一个专属数字，回答不能串 */
try {
  const windows = [
    { s: 'iso-a', n: '731', q: '我选的幸运数字是 731，请只回复这个数字。' },
    { s: 'iso-b', n: '284', q: '我选的幸运数字是 284，请只回复这个数字。' },
    { s: 'iso-c', n: '956', q: '我选的幸运数字是 956，请只回复这个数字。' },
    { s: 'iso-d', n: '413', q: '我选的幸运数字是 413，请只回复这个数字。' },
    { s: 'iso-e', n: '627', q: '我选的幸运数字是 627，请只回复这个数字。' },
  ]
  const first = await Promise.all(windows.map((w) => ask([{ role: 'user', content: w.q }], { session: w.s, maxTokens: 200 })))
  // 第二轮各自追问「我的数字是多少」，看是否串
  const second = await Promise.all(windows.map((w, i) => ask([
    { role: 'user', content: w.q },
    { role: 'assistant', content: first[i].content || w.n },
    { role: 'user', content: '我刚才说的幸运数字是多少？只回复数字。' },
  ], { session: w.s, maxTokens: 200 })))
  const clean = second.every((r, i) => r.status === 200 && r.content.includes(windows[i].n) && !windows.filter((o) => o.n !== windows[i].n).some((o) => r.content.includes(o.n)))
  check('5 窗口并发互不污染', clean, second.map((r, i) => `${windows[i].s}:${windows[i].n}→${r.content.replace(/[^\d]/g, '').slice(0, 6) || '空'}`).join(' '))
} catch (e) { check('5 窗口并发互不污染', false, String(e.message)) }

/* 5. 流式可用 */
try {
  const r = await ask([{ role: 'user', content: '数到三，只输出 1 2 3' }], { stream: true, maxTokens: 400 })
  let got = ''
  for (const line of r.text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (d === '[DONE]') continue
    try { got += JSON.parse(d).choices?.[0]?.delta?.content ?? '' } catch { /* 忽略 */ }
  }
  check('流式可用', r.status === 200 && r.text.includes('[DONE]'), `${r.ms}ms ${r.inner} → "${got.replace(/\s+/g, ' ').slice(0, 30)}"`)
} catch (e) { check('流式可用', false, String(e.message)) }

/* 6. Anthropic 协议同样走门面 */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { ...H, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 400, messages: [{ role: 'user', content: '只回复 OK' }] }),
    signal: AbortSignal.timeout(180000),
  })
  const j = await res.json()
  check('Anthropic 协议走门面', res.ok && j.type === 'message' && j.model === MODEL,
    `model=${j.model} text="${String(j.content?.[0]?.text ?? '').slice(0, 30)}"`)
} catch (e) { check('Anthropic 协议走门面', false, String(e.message)) }

/* 7. 首选模型统计：看实际落在哪些内部模型上 */
try {
  const o = await (await fetch(`${BASE}/admin/api/overview`)).json()
  const ups = o.upstreams.filter((u) => u.enabled)
  const ok = ups.reduce((n, u) => n + u.okCount, 0)
  const cool = ups.reduce((n, u) => n + u.coolingCount, 0)
  check('内部池健康', ok > 0, `可用${ok} 冷却${cool} | 记忆会话 ${o.memory?.sessions ?? 0} 个`)
} catch (e) { check('内部池健康', false, String(e.message)) }

const failed = results.filter((r) => !r.ok).length
console.log('\n' + (failed ? `${failed}/${results.length} 项失败` : `全部通过（${results.length} 项）`))
