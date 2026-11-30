/** 对指定匿名端点做免费模型实测筛选，输出可直接写进配置的模型清单。 */
import { writeFileSync } from 'node:fs'
import { probeUpstream } from '../src/probe.mjs'

const ENDPOINTS = (process.env.PROBE_EPS ?? 'ovh,llm7,navy,airforce').split(',').map((s) => s.trim())

const MAP = {
  ovh: { base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', limit: 40 },
  llm7: { base: 'https://api.llm7.io/v1', limit: 60 },
  navy: { base: 'https://api.navy/v1', limit: 50 },
  airforce: { base: 'https://api.airforce/v1', limit: 40 },
  pollinations: { base: 'https://text.pollinations.ai/openai', limit: 5, pollinations: true },
}

const all = {}

for (const id of ENDPOINTS) {
  const spec = MAP[id]
  if (!spec) { console.log('未知端点', id); continue }
  let models = []
  try {
    const res = await fetch(spec.base.replace(/\/openai$/, '') + (spec.pollinations ? '/models' : '/models'), { signal: AbortSignal.timeout(15000) })
    const json = await res.json()
    const list = Array.isArray(json) ? json : (json?.data ?? json?.models ?? [])
    models = list.map((m) => m.id ?? m.name).filter(Boolean).slice(0, spec.limit)
  } catch (error) {
    console.log(id, '模型列表失败:', String(error?.message || error).slice(0, 80))
    continue
  }
  const upstream = { id, baseURL: spec.base, auth: 'none', keys: [], models: models.map((x) => ({ id: x })), template: spec.pollinations ? 'pollinations' : 'custom' }
  const result = await probeUpstream(upstream, { limit: models.length, concurrency: 6, timeoutMs: 15000 })
  const codes = {}
  for (const r of result.rejected) codes[r.status] = (codes[r.status] ?? 0) + 1
  all[id] = { tried: result.tried, usable: result.usable, rejectedCodes: codes }
  console.log(`\n=== ${id}  tried=${result.tried}  可用=${result.usable.length}  拒绝分布=${JSON.stringify(codes)}`)
  for (const u of result.usable) {
    console.log('  OK ', u.id.padEnd(32), (u.ms + 'ms').padEnd(8), 'tools=' + String(u.supportsTools).padEnd(6), '"' + u.sample + '"')
  }
}

writeFileSync('docs/probe-result.json', JSON.stringify(all, null, 2))
console.log('\n明细已写入 docs/probe-result.json')
