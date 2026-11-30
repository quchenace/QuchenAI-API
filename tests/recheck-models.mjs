/** 复检失败模型：OVH qwen 系列 + ark glm 系列（放大 token 预算）。 */
import { probeUpstream } from '../src/probe.mjs'
import { readFileSync } from 'node:fs'

const OVH = { id: 'ovh', baseURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', auth: 'none', keys: [], template: 'custom' }
const QWEN = ['Qwen3.5-397B-A17B', 'Qwen3.8-27B', 'Qwen3.5-9B', 'qwen3-vl-30b-a3b', 'Qwen2.5-VL-72B-Instruct', 'qwen3.6-35b-a3b']

console.log('=== OVH qwen 复检（25s 超时，单并发）===')
for (const model of QWEN) {
  const r = await probeUpstream({ ...OVH, models: [{ id: model }] }, { limit: 1, concurrency: 1, timeoutMs: 25000 })
  if (r.usable.length) console.log('OK  ', model.padEnd(30), r.usable[0].ms + 'ms', JSON.stringify(r.usable[0].sample))
  else console.log('FAIL', model.padEnd(30), r.rejected[0]?.status, String(r.rejected[0]?.detail ?? '').slice(0, 90))
}

console.log('\n=== ark glm 放大 token 预算 ===')
const key = (readFileSync('C:/Users/Administrator/.dsh/.credentials.yaml', 'utf8').match(/ark-[A-Za-z0-9_\-]{10,}/) ?? [])[0]
for (const model of ['glm-5.3', 'glm-5.3-flash', 'glm-latest']) {
  for (const budget of [4000]) {
    const t0 = Date.now()
    const res = await fetch('https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: '用一句话介绍你自己' }], max_tokens: budget }),
      signal: AbortSignal.timeout(180000),
    })
    const json = await res.json()
    const msg = json.choices?.[0]?.message ?? {}
    console.log(model.padEnd(16), 'budget=' + budget, res.status, Date.now() - t0 + 'ms',
      'content=' + JSON.stringify(String(msg.content ?? '').slice(0, 40)),
      'reasoning=' + String(msg.reasoning_content ?? '').length,
      'finish=' + json.choices?.[0]?.finish_reason)
  }
}
