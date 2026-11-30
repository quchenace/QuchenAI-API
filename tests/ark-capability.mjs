/** 验证 ark plan 端点的流式、工具调用、长上下文能力。 */
import { readFileSync } from 'node:fs'

const key = (readFileSync('C:/Users/Administrator/.dsh/.credentials.yaml', 'utf8').match(/ark-[A-Za-z0-9_\-]{10,}/) ?? [])[0]
const URL = 'https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions'
const MODEL = process.env.MODEL || 'deepseek-v4.1-flash'

const checks = []
const push = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }

/* 1. 流式 */
try {
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: MODEL, stream: true, max_tokens: 80, messages: [{ role: 'user', content: '从1数到5，只输出数字' }] }),
    signal: AbortSignal.timeout(60000),
  })
  let chunks = 0, text = '', done = false, reasoning = 0
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  while (true) {
    const { value, done: end } = await reader.read()
    if (end) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2)
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') { done = true; continue }
        try {
          const j = JSON.parse(data)
          chunks++
          if (j.choices?.[0]?.delta?.content) text += j.choices[0].delta.content
          if (j.choices?.[0]?.delta?.reasoning_content) reasoning++
        } catch { /* 忽略 */ }
      }
    }
  }
  push('ark plan 流式 SSE', res.ok && chunks > 0 && done, `chunks=${chunks} reasoning块=${reasoning} text="${text.slice(0, 40)}"`)
} catch (e) { push('ark plan 流式 SSE', false, String(e.message || e)) }

/* 2. 工具调用 */
try {
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 256,
      messages: [{ role: 'user', content: '用 ping 工具测 example.com，必须调用工具，不要解释' }],
      tools: [{ type: 'function', function: { name: 'ping', description: 'ping 一个主机', parameters: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] } } }],
      tool_choice: 'auto',
    }),
    signal: AbortSignal.timeout(60000),
  })
  const json = await res.json()
  const calls = json.choices?.[0]?.message?.tool_calls ?? []
  push('ark plan 工具调用', calls.length > 0, calls.length ? `tool=${calls[0]?.function?.name} args=${String(calls[0]?.function?.arguments).slice(0, 60)}` : '未触发工具（模型差异）')
} catch (e) { push('ark plan 工具调用', false, String(e.message || e)) }

/* 3. system prompt + 多轮 */
try {
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL, max_tokens: 60,
      messages: [
        { role: 'system', content: '你是一个只回答两个字的机器人。' },
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好。' },
        { role: 'user', content: '再说一次' },
      ],
    }),
    signal: AbortSignal.timeout(60000),
  })
  const json = await res.json()
  push('ark plan system+多轮', res.ok, `content="${String(json.choices?.[0]?.message?.content ?? '').slice(0, 40)}"`)
} catch (e) { push('ark plan system+多轮', false, String(e.message || e)) }

/* 4. 长输出（max_tokens 2000） */
try {
  const t0 = Date.now()
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: MODEL, max_tokens: 2000, messages: [{ role: 'user', content: '用 300 字介绍网关的作用' }] }),
    signal: AbortSignal.timeout(180000),
  })
  const json = await res.json()
  const u = json.usage ?? {}
  push('ark plan 长输出', res.ok && (u.completion_tokens ?? 0) > 100, `${Date.now() - t0}ms completion=${u.completion_tokens}`)
} catch (e) { push('ark plan 长输出', false, String(e.message || e)) }

const failed = checks.filter((c) => !c.ok).length
console.log('\n' + (failed ? `${failed} 项失败` : '全部通过'))
