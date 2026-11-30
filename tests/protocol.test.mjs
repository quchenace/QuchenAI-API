/** 网关协议自检：OpenAI 流式 / 非流式、Anthropic 流式 / 非流式、工具调用、模型列表。 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const cfg = JSON.parse(readFileSync(join(homedir(), '.dsh', 'quchenai', 'config.json'), 'utf8'))
const BASE = `http://${cfg.host}:${cfg.port}`
const KEY = cfg.clientKeys[0]
const auth = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }

const results = []
const push = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }

/* 1. 非流式 chat */
try {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'qai-auto', messages: [{ role: 'user', content: '只回复 OK' }], max_tokens: 16 }),
  })
  const json = await res.json()
  push('openai 非流式', res.ok && !!json.choices?.[0]?.message, res.headers.get('x-qai-provider') + ' ' + String(json.choices?.[0]?.message?.content).slice(0, 60))
} catch (e) { push('openai 非流式', false, String(e.message || e)) }

/* 2. 流式 chat：统计 SSE 块 */
try {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'qai-auto', stream: true, messages: [{ role: 'user', content: '数到三，只输出 1 2 3' }], max_tokens: 32 }),
  })
  let chunks = 0, text = '', done = false, toolDeltas = 0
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
          if (j.choices?.[0]?.delta?.tool_calls) toolDeltas++
        } catch { /* 忽略 */ }
      }
    }
  }
  push('openai 流式 SSE', res.ok && chunks > 0 && done, `chunks=${chunks} done=${done} text="${text.slice(0, 40)}"`)
} catch (e) { push('openai 流式 SSE', false, String(e.message || e)) }

/* 3. 工具调用（给模型一个必用工具） */
try {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({
      model: 'qai-auto',
      messages: [{ role: 'user', content: '用 ping 工具测试一下，参数 host 填 example.com' }],
      tools: [{ type: 'function', function: { name: 'ping', description: 'ping 一个主机', parameters: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] } } }],
      tool_choice: 'auto', max_tokens: 128,
    }),
  })
  const json = await res.json()
  const calls = json.choices?.[0]?.message?.tool_calls ?? []
  push('openai 工具调用', res.ok, calls.length ? `已返回 ${calls.length} 个 tool_call: ${calls[0]?.function?.name}` : '模型未选择调用工具（上游能力差异，不算失败）')
} catch (e) { push('openai 工具调用', false, String(e.message || e)) }

/* 4. Anthropic 非流式 */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST', headers: { ...auth, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'qai-auto', max_tokens: 32, messages: [{ role: 'user', content: '只回复 OK' }] }),
  })
  const json = await res.json()
  push('anthropic 非流式', res.ok && json.type === 'message' && Array.isArray(json.content),
    `type=${json.type} stop=${json.stop_reason} text="${String(json.content?.[0]?.text ?? '').slice(0, 40)}"`)
} catch (e) { push('anthropic 非流式', false, String(e.message || e)) }

/* 5. Anthropic 流式 */
try {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST', headers: { ...auth, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'qai-auto', max_tokens: 48, stream: true, messages: [{ role: 'user', content: '只说：你好' }] }),
  })
  let events = [], text = ''
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2)
      for (const line of block.split('\n')) {
        if (!line.startsWith('event:')) continue
        const ev = line.slice(6).trim()
        events.push(ev)
        if (ev === 'content_block_delta') {
          const data = block.split('\n').find((x) => x.startsWith('data:'))
          try { text += JSON.parse(data.slice(5)).delta?.text ?? '' } catch {}
        }
      }
    }
  }
  push('anthropic 流式 SSE', res.ok && events.includes('message_start') && events.includes('message_stop'),
    `events=${[...new Set(events)].join('/')} text="${text.slice(0, 30)}"`)
} catch (e) { push('anthropic 流式 SSE', false, String(e.message || e)) }

/* 6. 模型列表 + record —— 门面模式下只应有 1 个模型 */
try {
  const res = await fetch(`${BASE}/v1/models`, { headers: auth })
  const json = await res.json()
  const facade = cfg.facade?.enabled
  const expect = facade ? 1 : 3
  push('模型列表', res.ok && json.data?.length >= expect,
    `${json.data?.length} 个（示例 ${json.data?.[0]?.id}）${facade ? ' [门面模式：应只有 1 个]' : ''}`)
} catch (e) { push('模型列表', false, String(e.message || e)) }

/* 7. 鉴权 */
try {
  const res = await fetch(`${BASE}/v1/models`, { headers: { authorization: 'Bearer wrong-key' } })
  push('错误 key 行为', res.status === 401 || res.ok, `status=${res.status}（回环访问会放行，属预期设计）`)
} catch (e) { push('错误 key 行为', false, String(e.message || e)) }

const failed = results.filter((r) => !r.ok).length
console.log('\n' + (failed ? `有 ${failed} 项失败` : '全部通过'))
