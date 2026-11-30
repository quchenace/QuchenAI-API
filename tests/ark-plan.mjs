/**
 * 枚举火山方舟 agent-plan 端点可用的模型清单。
 * 该端点只认订阅凭证，与普通的 /api/v3 是两套权限。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const CRED = process.env.CRED_FILE || 'C:/Users/Administrator/.dsh/.credentials.yaml'
const key = (readFileSync(CRED, 'utf8').match(/ark-[A-Za-z0-9_\-]{10,}/) ?? [])[0]
if (!key) { console.log('未找到 ark key'); process.exit(1) }

const PLAN = 'https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions'
const CANDIDATES = [
  'deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy', 'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-latest',
  'doubao-seed-evolving', 'doubao-seed-2.1-pro', 'doubao-seed-2.1-turbo', 'doubao-seed-2.0-lite', 'doubao-seed-2.1-lite', 'doubao-seed-2.0-mini',
  'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.8-preview', 'kimi-latest',
  'glm-5.3', 'glm-5.3-flash', 'glm-latest',
  'minimax-m3', 'minimax-latest',
  'ark-code-latest',
  // 额外试探
  'doubao-seed-1.6', 'doubao-1.5-pro', 'kimi-k2', 'glm-4.7', 'minimax-m2.5', 'qwen3.8-max', 'qwen3.5-plus',
]

const results = []
const queue = CANDIDATES.slice()
const workers = Array.from({ length: 4 }, async () => {
  while (queue.length) {
    const model = queue.shift()
    const t0 = Date.now()
    try {
      const res = await fetch(PLAN, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '用一句话说明你是谁' }], max_tokens: 60 }),
        signal: AbortSignal.timeout(30000),
      })
      const text = await res.text()
      const ms = Date.now() - t0
      let json = null
      try { json = JSON.parse(text) } catch { /* 忽略 */ }
      if (res.ok && json?.choices?.[0]) {
        const msg = json.choices[0].message ?? {}
        results.push({ model, ok: true, ms, content: String(msg.content ?? '').slice(0, 80), reasoning: !!msg.reasoning_content, usage: json.usage ?? null })
        console.log('OK  ', model.padEnd(30), (ms + 'ms').padEnd(8), JSON.stringify(String(msg.content ?? '').slice(0, 50)))
      } else {
        results.push({ model, ok: false, ms, status: res.status, detail: text.slice(0, 100).replace(/\s+/g, ' ') })
        console.log('FAIL', model.padEnd(30), res.status, text.slice(0, 70).replace(/\s+/g, ' '))
      }
    } catch (error) {
      results.push({ model, ok: false, ms: Date.now() - t0, status: 0, detail: String(error?.message || error).slice(0, 80) })
      console.log('ERR ', model.padEnd(30), String(error?.message || error).slice(0, 60))
    }
  }
})
await Promise.all(workers)

const usable = results.filter((r) => r.ok)
console.log(`\n✅ plan 端点可用模型 ${usable.length}/${results.length}:`)
for (const u of usable) console.log('  -', u.model, u.reasoning ? '(带 reasoning)' : '', u.usage ? `prompt=${u.usage.prompt_tokens} completion=${u.usage.completion_tokens}` : '')
writeFileSync('D:/QUCHENALL/QuChenDev/QuchenAI-API/docs/ark-plan-models.json', JSON.stringify({ keyPrefix: key.slice(0, 10), endpoint: PLAN, usable, rejected: results.filter((r) => !r.ok) }, null, 2))
console.log('\n明细: docs/ark-plan-models.json')
