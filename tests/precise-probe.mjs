/**
 * 全模型精探：对已知可用的匿名上游，把它列表里的每个模型都打一遍，
 * 产出「按延迟排序的可用模型清单」+「死模型清单」，供网关据此建池。
 */
import { writeFileSync } from 'node:fs'
import { probeUpstream } from '../src/probe.mjs'

const UPSTREAMS = {
  ovh: { baseURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', modelsURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models', auth: 'none', template: 'custom' },
  kilo: { baseURL: 'https://ai-gateway.kilo.ai/api/v1', modelsURL: 'https://ai-gateway.kilo.ai/api/v1/models', auth: 'none', template: 'custom' },
  pollinations: { baseURL: 'https://text.pollinations.ai/openai', modelsURL: 'https://text.pollinations.ai/models', auth: 'none', template: 'pollinations' },
}

/** 只挑可能做对话的模型，跳过 TTS/ASR/图像/embedding。 */
const NON_CHAT = /(whisper|tts|asr|speech|audio|embed|image|vision-ocr|stable-diffusion|sdxl|nvr-tts|guard|safety|summarise|extract|translate|mt2|lyria|clip)/i

const out = {}

for (const [id, spec] of Object.entries(UPSTREAMS)) {
  let models = []
  try {
    const res = await fetch(spec.modelsURL, { signal: AbortSignal.timeout(20000) })
    const json = await res.json()
    const list = Array.isArray(json) ? json : (json?.data ?? json?.models ?? [])
    models = list.map((m) => (typeof m === 'string' ? m : (m?.id ?? m?.name))).filter(Boolean)
  } catch (error) {
    console.log(id, '列表失败', String(error?.message || error).slice(0, 60))
    continue
  }

  const chatModels = models.filter((m) => !NON_CHAT.test(m))
  console.log(`\n=== ${id}: 共 ${models.length} 个，过滤后 ${chatModels.length} 个对话模型 ===`)

  const result = await probeUpstream({ ...spec, id, keys: [], models: chatModels.map((m) => ({ id: m })) }, { limit: chatModels.length, concurrency: 5, timeoutMs: 25000 })
  const usable = result.usable.sort((a, b) => a.ms - b.ms)
  const codes = {}
  for (const r of result.rejected) codes[r.status] = (codes[r.status] ?? 0) + 1

  console.log(`可用 ${usable.length}/${result.tried}，拒绝分布 ${JSON.stringify(codes)}`)
  for (const u of usable) console.log(`   OK ${u.id.padEnd(44)} ${String(u.ms) + 'ms'} ${u.supportsTools ? '[tools]' : ''} "${u.sample}"`)

  out[id] = {
    baseURL: spec.baseURL,
    template: spec.template,
    total: models.length,
    usable: usable.map((u) => ({ id: u.id, ms: u.ms, tools: u.supportsTools, sample: u.sample })),
    dead: result.rejected.map((r) => ({ id: r.model, status: r.status })),
  }
}

writeFileSync('docs/precise.json', JSON.stringify(out, null, 2))
const totalUsable = Object.values(out).reduce((n, u) => n + u.usable.length, 0)
console.log(`\n=== 合计可用模型 ${totalUsable} 个 ===`)
console.log('明细: docs/precise.json')
