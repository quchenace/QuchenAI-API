/**
 * 第二轮专项探测：聚焦「无需 key 即可匿名推理」的免费端点，
 * 并对 OVH Kepler / Pollinations 逐个模型做可用性与并发/流式/工具支持测试。
 */
const TIMEOUT = 15000

const ANON_ENDPOINTS = [
  { id: 'llm7', base: 'https://api.llm7.io/v1', models: 'https://api.llm7.io/v1/models', model: 'gpt-4o-mini' },
  { id: 'hackclub', base: 'https://ai.hackclub.com', models: 'https://ai.hackclub.com/v1/models', model: 'qwen/qwen3-32b' },
  { id: 'airforce', base: 'https://api.airforce/v1', models: 'https://api.airforce/v1/models', model: 'gpt-4o-mini' },
  { id: 'ovh', base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', models: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models', model: 'solaria-3' },
  { id: 'pollinations', base: 'https://text.pollinations.ai/openai', models: 'https://text.pollinations.ai/models', model: 'openai-fast' },
  { id: 'pollinations-v1', base: 'https://text.pollinations.ai/openai/v1', models: 'https://text.pollinations.ai/models', model: 'openai-fast' },
  { id: 'cerebras-free', base: 'https://api.cerebras.ai/v1', models: 'https://api.cerebras.ai/v1/models', model: 'llama3.3-70b' },
  { id: 'navy', base: 'https://api.navy/v1', models: 'https://api.navy/v1/models', model: 'gpt-4o-mini' },
  { id: 'zen', base: 'https://api.zengpt?'.replace('?', ''), models: null, model: '' },
  { id: 'chatanywhere', base: 'https://api.chatanywhere.tech/v1', models: 'https://api.chatanywhere.tech/v1/models', model: 'gpt-4o-mini' },
  { id: 'gpt4free-local', base: 'http://127.0.0.1:1337/v1', models: 'http://127.0.0.1:1337/v1/models', model: 'gpt-4o-mini' },
  { id: 'ddg-openai', base: 'https://duckduckgo.com/duckchat/v1', models: null, model: 'gpt-4o-mini' },
]

async function get(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) })
    const ct = res.headers.get('content-type') || ''
    const text = await res.text()
    return { status: res.status, ct, text }
  } catch (e) { return { status: 0, ct: '', text: String(e.message || e) } }
}

async function chat(ep, model, { stream = false, tools = false } = {}) {
  const body = {
    model,
    messages: [{ role: 'user', content: '只回复两个字：成功' }],
    max_tokens: 32,
  }
  if (stream) body.stream = true
  if (tools) {
    body.tools = [{ type: 'function', function: { name: 'ping', description: 'ping 主机', parameters: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] } } }]
    body.messages = [{ role: 'user', content: '用 ping 工具测试 example.com，必须调用工具' }]
  }
  const t0 = Date.now()
  try {
    const res = await fetch(`${ep.base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    const ct = res.headers.get('content-type') || ''
    if (stream) {
      let chunks = 0
      let text = ''
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        const s = dec.decode(value, { stream: true })
        if (s.includes('data:')) chunks++
        for (const line of s.split('\n')) if (line.startsWith('data:') && line.slice(5).trim() !== '[DONE]') {
          try { const j = JSON.parse(line.slice(5)); text += j.choices?.[0]?.delta?.content ?? '' } catch {}
        }
      }
      return { status: res.status, ms: Date.now() - t0, ct, chunks, text: text.slice(0, 60) }
    }
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    const content = json?.choices?.[0]?.message?.content ?? ''
    const calls = json?.choices?.[0]?.message?.tool_calls ?? []
    return { status: res.status, ms: Date.now() - t0, ct, content: String(content).slice(0, 60), toolCalls: calls.length, raw: text.slice(0, 160).replace(/\s+/g, ' ') }
  } catch (e) { return { status: 0, ms: Date.now() - t0, error: String(e.message || e).slice(0, 100) } }
}

console.log('=== 匿名端点：模型列表 + 推理 ===')
for (const ep of ANON_ENDPOINTS) {
  if (!ep.model) continue
  const m = ep.models ? await get(ep.models, { accept: 'application/json' }) : { status: null, text: '' }
  let count = null
  let first = ''
  if (m.status === 200 && m.ct.includes('json')) {
    try {
      const j = JSON.parse(m.text)
      const list = Array.isArray(j) ? j : (j.data ?? j.models ?? [])
      count = list.length
      first = list[0]?.id ?? list[0]?.name ?? ''
    } catch {}
  }
  const r = await chat(ep, ep.model)
  console.log(
    ep.id.padEnd(16),
    'models=' + String(m.status).padEnd(4),
    'n=' + String(count ?? '-').padEnd(5),
    'chat=' + String(r.status).padEnd(4),
    String(r.ms) + 'ms',
    r.content ? `"${r.content}"` : (r.error || r.raw || '').slice(0, 70),
  )
  if (count && first) console.log(' '.repeat(16), '首个模型:', first)
}

console.log('\n=== OVH Kepler 逐模型可用性 ===')
const ovh = ANON_ENDPOINTS.find((e) => e.id === 'ovh')
const modelsRes = await get(ovh.models, { accept: 'application/json' })
let ovhModels = []
try {
  const j = JSON.parse(modelsRes.text)
  ovhModels = (j.data ?? j).map((x) => x.id ?? x.name).filter(Boolean)
} catch {}
console.log('模型总数:', ovhModels.length)
const pick = ovhModels.slice(0, 12)
const results = []
const queue = pick.slice()
const workers = Array.from({ length: 6 }, async () => {
  while (queue.length) {
    const model = queue.shift()
    const r = await chat(ovh, model)
    results.push({ model, ...r })
  }
})
await Promise.all(workers)
for (const r of results.sort((a, b) => (b.status === 200) - (a.status === 200))) {
  console.log(' ', r.model.padEnd(28), r.status, String(r.ms) + 'ms', r.content ? `"${r.content}"` : (r.raw || r.error || '').slice(0, 60))
}

console.log('\n=== 能力探测（流式 / 工具调用）===')
for (const model of ['solaria-3', 'clef-flash']) {
  if (!ovhModels.includes(model)) continue
  const s = await chat(ovh, model, { stream: true })
  console.log(`OVH ${model} 流式:`, s.status, `${s.ms}ms`, 'chunks=' + s.chunks, `"${s.text}"`)
}
const pt = await chat({ base: 'https://text.pollinations.ai/openai' }, 'openai-fast', { tools: true })
console.log('Pollinations 工具调用:', pt.status, 'toolCalls=' + pt.toolCalls, pt.raw?.slice(0, 80))
