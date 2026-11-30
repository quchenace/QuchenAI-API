/**
 * 全目录匿名可用性扫描：读取 free-models 目录（76 个 provider），
 * 对每个 baseUrl 做「模型列表 + 无 key 推理」探测，找出真正免 key 或免费额度的来源。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const CATALOG = process.env.FREE_CATALOG || 'D:/QUCHENALL/QuChenDev/_src/QuChen-AI/apps/host/server/free-models.json'
const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'))
const TIMEOUT = 12000

const SKIP = new Set(['vertex', 'vertex-partner', 'azure_openai', 'bedrock', 'openai', 'github_copilot', 'llamafile', 'llamacpp', 'lmstudio'])

function modelListOf(p) {
  return (p.models ?? []).map((m) => m.id).filter(Boolean)
}

async function probeProvider(p) {
  const base = String(p.baseUrl ?? '').replace(/\/+$/, '')
  const out = { id: p.id, base, category: p.category, score: 0 }
  if (!base || base.includes('{')) { out.note = '占位 URL，跳过'; return out }
  // 1) 模型列表
  try {
    const res = await fetch(`${base}/models`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) })
    out.modelsStatus = res.status
    const text = await res.text()
    if (res.ok && text.trim().startsWith('{')) {
      try {
        const json = JSON.parse(text)
        const list = Array.isArray(json) ? json : (json.data ?? json.models ?? [])
        out.liveCount = list.length
        out.firstModel = list[0]?.id ?? list[0]?.name ?? ''
      } catch { out.note = '列表非 JSON' }
    }
  } catch (error) { out.modelsStatus = 0; out.note = String(error?.message || error).slice(0, 60) }

  // 2) 无 key 推理
  const candidates = [out.firstModel, ...modelListOf(p)].filter(Boolean).slice(0, 3)
  for (const model of candidates) {
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复 OK' }], max_tokens: 12 }),
        signal: AbortSignal.timeout(TIMEOUT),
      })
      const text = await res.text()
      if (res.ok && text.trim().startsWith('{')) {
        const json = JSON.parse(text)
        const content = json?.choices?.[0]?.message?.content
        if (content != null) {
          out.chatStatus = 200
          out.chatModel = model
          out.sample = String(content).slice(0, 40)
          out.score = 10
          break
        }
      }
      out.chatStatus = res.status
      out.chatDetail = text.slice(0, 100).replace(/\s+/g, ' ')
    } catch (error) { out.chatStatus = 0; out.chatDetail = String(error?.message || error).slice(0, 60) }
  }
  return out
}

const targets = catalog.providers.filter((p) => !SKIP.has(p.id))
const results = []
const queue = targets.slice()
const workers = Array.from({ length: 10 }, async () => {
  while (queue.length) results.push(await probeProvider(queue.shift()))
})
await Promise.all(workers)

results.sort((a, b) => b.score - a.score || (a.modelsStatus === 200 ? -1 : 1))
console.log('provider'.padEnd(22), '分类'.padEnd(10), '列表'.padEnd(5), '推理'.padEnd(5), '模型', '说明')
for (const r of results) {
  console.log(
    r.id.padEnd(22),
    String(r.category).padEnd(10),
    String(r.modelsStatus ?? '-').padEnd(5),
    String(r.chatStatus ?? '-').padEnd(5),
    String(r.chatModel ?? r.firstModel ?? '-').slice(0, 30).padEnd(30),
    (r.sample ?? r.note ?? r.chatDetail ?? '').slice(0, 60),
  )
}
const anon = results.filter((r) => r.score > 0)
console.log(`\n✅ 无 key 可推理: ${anon.length} 个 -> ${anon.map((r) => r.id).join(', ')}`)
console.log(`📋 仅模型列表公开: ${results.filter((r) => r.modelsStatus === 200 && r.score === 0).length} 个`)
writeFileSync('docs/scan-catalog.json', JSON.stringify(results, null, 2))
console.log('明细: docs/scan-catalog.json')
