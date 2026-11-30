/**
 * 全量验收：逐个模型 + 逐个别名 + 双协议 + 流式，统计成功率与延迟。
 * 用法: node tests/acceptance.mjs [--models] [--aliases] [--protocol]
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const cfg = JSON.parse(readFileSync(join(homedir(), '.dsh', 'quchenai', 'config.json'), 'utf8'))
const BASE = `http://${cfg.host}:${cfg.port}`
const KEY = cfg.clientKeys[0]
const H = { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }

const want = (flag) => process.argv.includes(flag) || process.argv.length === 2

async function chat(model, { maxTokens = 400, prompt = '用一句话介绍你自己', timeoutMs = 120000 } = {}) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST', headers: H, signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }),
    })
    const json = await res.json().catch(() => ({}))
    const msg = json.choices?.[0]?.message ?? {}
    return {
      model, ok: res.ok && (String(msg.content ?? '').trim().length > 0 || (msg.tool_calls?.length ?? 0) > 0),
      status: res.status, ms: Date.now() - t0, provider: res.headers.get('x-qai-provider'),
      text: String(msg.content ?? '').replace(/\s+/g, ' ').slice(0, 50),
      error: res.ok ? (String(msg.content ?? '').trim() ? null : '空回复') : (json.error?.message ?? '').slice(0, 80),
    }
  } catch (error) {
    return { model, ok: false, status: 0, ms: Date.now() - t0, provider: null, text: '', error: String(error?.message || error).slice(0, 60) }
  }
}

async function runGroup(label, models, concurrency = 3) {
  console.log(`\n=== ${label}（${models.length} 个）===`)
  const out = []
  const queue = models.slice()
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const r = await chat(queue.shift())
      out.push(r)
      console.log(r.ok ? 'PASS' : 'FAIL', r.model.padEnd(46), String(r.status).padEnd(4), (r.ms + 'ms').padEnd(9), (r.provider ?? '-').padEnd(9), r.ok ? r.text : r.error)
    }
  })
  await Promise.all(workers)
  const pass = out.filter((r) => r.ok).length
  const slowest = out.reduce((a, b) => (a.ms > b.ms ? a : b))
  console.log(`→ ${label}: ${pass}/${out.length} 通过，最慢 ${slowest.ms}ms（${slowest.model}）`)
  return out
}

const results = {}

if (want('--aliases')) {
  results.aliases = await runGroup('别名（客户端实际会请求的名字）', Object.keys(cfg.aliases).filter((a) => a !== 'auto'), 3)
}
if (want('--models')) {
  const ark = (cfg.upstreams['ark-plan']?.models ?? []).map((m) => `ark-plan/${m.id}`)
  const kilo = (cfg.upstreams.kilo?.models ?? []).map((m) => `kilo/${m.id}`)
  const ovh = (cfg.upstreams.ovh?.models ?? []).map((m) => `ovh/${m.id}`)
  results.ark = await runGroup('火山方舟套餐端点', ark, 2)
  results.kilo = await runGroup('Kilo 匿名免费', kilo, 2)
  results.ovh = await runGroup('OVH 匿名免费', ovh, 2)
}

if (want('--protocol')) {
  console.log('\n=== 双协议 / 流式 ===')
  const checks = []
  const check = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }

  // 流式（openai）
  {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, max_tokens: 400, messages: [{ role: 'user', content: '数到五' }] }),
      signal: AbortSignal.timeout(120000),
    })
    let chunks = 0, text = '', done = false
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''
    while (true) {
      const { value, done: end } = await reader.read(); if (end) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const b = buf.slice(0, i); buf = buf.slice(i + 2)
        for (const l of b.split('\n')) {
          if (!l.startsWith('data:')) continue
          const d = l.slice(5).trim()
          if (d === '[DONE]') { done = true; continue }
          try { const j = JSON.parse(d); chunks++; text += j.choices?.[0]?.delta?.content ?? '' } catch { /* 忽略 */ }
        }
      }
    }
    check('openai 流式', res.ok && chunks > 0 && done, `chunks=${chunks} provider=${res.headers.get('x-qai-provider')} text="${text.slice(0, 30)}"`)
  }
  // Anthropic 非流式
  {
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST', headers: { ...H, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 400, messages: [{ role: 'user', content: '只回复 OK' }] }),
      signal: AbortSignal.timeout(120000),
    })
    const j = await res.json()
    check('anthropic 非流式', res.ok && j.type === 'message', `stop=${j.stop_reason} text="${String(j.content?.[0]?.text ?? '').slice(0, 30)}"`)
  }
  // Anthropic 流式 + 工具
  {
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST', headers: { ...H, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash', max_tokens: 600, stream: true,
        messages: [{ role: 'user', content: '用 ping 工具测 example.com' }],
        tools: [{ name: 'ping', description: 'ping 主机', input_schema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] } }],
      }),
      signal: AbortSignal.timeout(120000),
    })
    const text = await res.text()
    check('anthropic 流式+工具', res.ok && text.includes('message_start') && text.includes('message_stop'),
      `events=${text.split('event: ').length - 1} 含tool_use=${text.includes('tool_use')}`)
  }
  // 模型列表
  {
    const res = await fetch(`${BASE}/v1/models`, { headers: H })
    const j = await res.json()
    check('模型列表', res.ok && j.data?.length > 20, `${j.data?.length} 个模型`)
  }
  // 缩略 max_tokens 自愈
  {
    const r = await chat('glm', { maxTokens: 100, prompt: '一句话介绍你自己' })
    check('推理预算自愈（max_tokens=100）', r.ok, `${r.ms}ms "${r.text}"`)
  }
  results.protocol = checks
}

console.log('\n========== 汇总 ==========')
let pass = 0, total = 0
for (const [k, v] of Object.entries(results)) {
  if (!Array.isArray(v)) continue
  const p = v.filter((x) => x.ok).length
  pass += p; total += v.length
  console.log(`${k.padEnd(12)} ${p}/${v.length}`)
}
if (want('--protocol')) {
  const p = results.protocol.filter((x) => x.ok).length
  pass += p; total += results.protocol.length
  console.log(`protocol     ${p}/${results.protocol.length}`)
}
console.log(`总计 ${pass}/${total} 通过（${((pass / total) * 100).toFixed(1)}%）`)
