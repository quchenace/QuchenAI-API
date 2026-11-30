/**
 * 大规模匿名端点猎取：对候选列表逐个打「模型列表 + 真实推理」，
 * 只保留当前真的能跑、且返回正文合法的端点。
 *
 * 判定标准（全部满足才算可用）：
 *   1. POST /chat/completions 返回 2xx
 *   2. 响应体是 JSON
 *   3. 有 content 或 tool_calls（不是被 reasoning 吃光的空壳）
 *
 * 用法: node tests/hunt.mjs [--concurrency N] [--json out.json] [--only id1,id2]
 */
import { writeFileSync } from 'node:fs'

const ARGS = process.argv.slice(2)
const CONC = Number(ARGS.includes('--concurrency') ? ARGS[ARGS.indexOf('--concurrency') + 1] : 6)
const OUT = ARGS.includes('--json') ? ARGS[ARGS.indexOf('--json') + 1] : 'docs/hunt.json'
const ONLY = ARGS.includes('--only') ? ARGS[ARGS.indexOf('--only') + 1].split(',') : null
const TIMEOUT = 18000

/**
 * 候选端点。base 指向 OpenAI 兼容根（/v1 或自带 /openai）。
 * key: null = 匿名；字符串 = 该服务公开/占位 key 形态。
 */
const CANDIDATES = [
  // —— 已实测可用 ——
  { id: 'kilo', base: 'https://ai-gateway.kilo.ai/api/v1', key: null, tier: 'balanced' },
  { id: 'ovh', base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', key: null, tier: 'balanced' },
  { id: 'pollinations', base: 'https://text.pollinations.ai/openai', key: null, tier: 'small', noSlash: true },

  // —— 常见"免 key / 公开 key"社区网关 ——
  { id: 'pawan', base: 'https://api.pawan.krd/v1', key: 'pk-free', tier: 'balanced' },
  { id: 'zukijourney', base: 'https://api.zukijourney.com/v1', key: 'zu-free', tier: 'balanced' },
  { id: 'mandrill', base: 'https://api.mandrillai.tech/v1', key: 'mr-free', tier: 'balanced' },
  { id: 'naga', base: 'https://api.naga.ac/v1', key: 'ng-free', tier: 'balanced' },
  { id: 'shard', base: 'https://api.shard-ai.xyz/v1', key: 'sk-free', tier: 'balanced' },
  { id: 'qewertyy', base: 'https://api.qewertyy.dev/models/v1', key: null, tier: 'small' },
  { id: 'kastg', base: 'https://api.kastg.xyz/api/ai/v1', key: null, tier: 'small' },
  { id: 'chatanywhere', base: 'https://api.chatanywhere.tech/v1', key: 'sk-free', tier: 'small' },
  { id: 'llm7', base: 'https://api.llm7.io/v1', key: 'unused', tier: 'balanced' },
  { id: 'airforce', base: 'https://api.airforce/v1', key: 'free', tier: 'balanced' },
  { id: 'navy', base: 'https://api.navy/v1', key: 'free', tier: 'balanced' },
  { id: 'hackclub', base: 'https://ai.hackclub.com/v1', key: null, tier: 'small' },
  { id: 'puter', base: 'https://api.puter.com/ai/openai/v1', key: null, tier: 'small' },
  { id: 'g4f', base: 'http://127.0.0.1:1337/v1', key: null, tier: 'balanced' },
  { id: 'webui', base: 'http://127.0.0.1:3000/v1', key: null, tier: 'small' },

  // —— 海外免费额度（需注册，但 key 形态宽松）——
  { id: 'groq', base: 'https://api.groq.com/openai/v1', key: null, tier: 'frontier' },
  { id: 'cerebras', base: 'https://api.cerebras.ai/v1', key: null, tier: 'frontier' },
  { id: 'nvidia', base: 'https://integrate.api.nvidia.com/v1', key: null, tier: 'frontier' },
  { id: 'openrouter', base: 'https://openrouter.ai/api/v1', key: null, tier: 'frontier' },
  { id: 'deepinfra', base: 'https://api.deepinfra.com/v1/openai', key: null, tier: 'frontier' },
  { id: 'chutes', base: 'https://llm.chutes.ai/v1', key: null, tier: 'frontier' },
  { id: 'sambanova', base: 'https://api.sambanova.ai/v1', key: null, tier: 'frontier' },
  { id: 'friendli', base: 'https://api.friendli.ai/serverless/v1', key: null, tier: 'frontier' },
  { id: 'novita', base: 'https://api.novita.ai/v3/openai', key: null, tier: 'frontier' },
  { id: 'modelscope', base: 'https://api-inference.modelscope.cn/v1', key: null, tier: 'frontier' },
  { id: 'siliconflow', base: 'https://api.siliconflow.cn/v1', key: null, tier: 'frontier' },
  { id: 'together', base: 'https://api.together.ai/v1', key: null, tier: 'frontier' },
  { id: 'hyperbolic', base: 'https://api.hyperbolic.xyz/v1', key: null, tier: 'frontier' },
  { id: 'nebius', base: 'https://api.studio.nebius.ai/v1', key: null, tier: 'frontier' },
  { id: 'scaleway', base: 'https://api.scaleway.ai/v1', key: null, tier: 'frontier' },
  { id: 'upstage', base: 'https://api.upstage.ai/v1', key: null, tier: 'frontier' },
  { id: 'fireworks', base: 'https://api.fireworks.ai/inference/v1', key: null, tier: 'frontier' },
  { id: 'gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: null, tier: 'frontier' },
  { id: 'github', base: 'https://models.github.ai/inference', key: null, tier: 'frontier' },
  { id: 'mistral', base: 'https://api.mistral.ai/v1', key: null, tier: 'frontier' },
  { id: 'xai', base: 'https://api.x.ai/v1', key: null, tier: 'frontier' },
  { id: 'cohere', base: 'https://api.cohere.ai/compatibility/v1', key: null, tier: 'frontier' },
  { id: 'vercel', base: 'https://ai-gateway.vercel.sh/v1', key: null, tier: 'frontier' },
  { id: 'bazaarlink', base: 'https://bazaarlink.ai/api/v1', key: null, tier: 'balanced' },
  { id: 'kimchi', base: 'https://llm.kimchi.dev/openai/v1', key: null, tier: 'balanced' },
  { id: 'opencode_zen', base: 'https://opencode.ai/zen/v1', key: null, tier: 'frontier' },
  { id: 'tokenrouter', base: 'https://api.tokenrouter.com/v1', key: null, tier: 'balanced' },
  { id: 'venice', base: 'https://api.venice.ai/api/v1', key: null, tier: 'balanced' },
  { id: 'zai', base: 'https://api.z.ai/api/paas/v4', key: null, tier: 'frontier' },
  { id: 'dashscope', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', key: null, tier: 'frontier' },
  { id: 'moonshot', base: 'https://api.moonshot.ai/v1', key: null, tier: 'frontier' },
  { id: 'minimax', base: 'https://api.minimax.io/v1', key: null, tier: 'frontier' },
  { id: 'baidu', base: 'https://qianfan.baidubce.com/v2', key: null, tier: 'frontier' },
  { id: 'ollama_cloud', base: 'https://ollama.com/v1', key: null, tier: 'frontier' },

  // —— 本机 ——
  { id: 'ollama', base: 'http://127.0.0.1:11434/v1', key: null, tier: 'small' },
  { id: 'lmstudio', base: 'http://127.0.0.1:1234/v1', key: null, tier: 'small' },
  { id: 'llamacpp', base: 'http://127.0.0.1:8080/v1', key: null, tier: 'small' },
  { id: 'vllm', base: 'http://127.0.0.1:8000/v1', key: null, tier: 'small' },
]

const targets = ONLY ? CANDIDATES.filter((c) => ONLY.includes(c.id)) : CANDIDATES

function headersFor(c) {
  const h = { 'content-type': 'application/json', accept: 'application/json' }
  if (c.key) h.authorization = `Bearer ${c.key}`
  return h
}

function chatURL(c) {
  const base = c.base.replace(/\/+$/, '')
  return c.noSlash ? base : `${base}/chat/completions`
}

async function listModels(c) {
  try {
    const res = await fetch(`${c.base.replace(/\/+$/, '')}/models`, { headers: headersFor(c), signal: AbortSignal.timeout(TIMEOUT) })
    if (!res.ok) return { status: res.status, models: [] }
    const ct = res.headers.get('content-type') ?? ''
    if (!ct.includes('json')) return { status: res.status, models: [], note: '非 JSON' }
    const json = await res.json()
    const list = Array.isArray(json) ? json : (json?.data ?? json?.models ?? [])
    return {
      status: res.status,
      models: list.map((m) => (typeof m === 'string' ? m : (m?.id ?? m?.name))).filter(Boolean),
    }
  } catch (error) {
    return { status: 0, models: [], note: String(error?.message || error).slice(0, 60) }
  }
}

/** 给一个模型打最小推理，判断能否真跑。 */
async function tryChat(c, model) {
  const t0 = Date.now()
  try {
    const res = await fetch(chatURL(c), {
      method: 'POST',
      headers: headersFor(c),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：成功' }], max_tokens: 120 }),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    const text = await res.text()
    const ms = Date.now() - t0
    if (!res.ok) return { ok: false, status: res.status, ms, detail: text.slice(0, 90).replace(/\s+/g, ' ') }
    let json = null
    try { json = JSON.parse(text) } catch { return { ok: false, status: 200, ms, detail: '非 JSON 响应' } }
    const msg = json?.choices?.[0]?.message ?? {}
    const content = typeof msg.content === 'string' ? msg.content.trim() : ''
    const calls = msg.tool_calls?.length ?? 0
    const reasoning = String(msg.reasoning_content ?? '').length
    if (content.length === 0 && calls === 0) {
      return { ok: false, status: 200, ms, detail: `空回复（reasoning ${reasoning} 字符）` }
    }
    return { ok: true, status: 200, ms, content: content.slice(0, 50), tools: calls > 0, reasoning: reasoning > 0 }
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - t0, detail: String(error?.message || error).slice(0, 70) }
  }
}

async function probe(c) {
  const out = { id: c.id, tier: c.tier, base: c.base, keyed: !!c.key, models: [], usable: [], rejected: [] }
  const list = await listModels(c)
  out.listStatus = list.status
  out.modelCount = list.models.length
  if (list.note) out.note = list.note

  // 挑候选模型：优先带 :free / free / auto 的，再取前几个
  let picks = list.models
  if (picks.length === 0) {
    // 列表不可用时用模板猜测
    picks = ['gpt-4o-mini', 'llama-3.3-70b-versatile', 'deepseek-chat', 'qwen2.5:7b', 'local-model']
  }
  const freeish = picks.filter((m) => /:free|free|auto/i.test(m))
  const ordered = [...freeish.slice(0, 8), ...picks.filter((m) => !freeish.includes(m)).slice(0, 6)]
  out.models = picks

  const queue = ordered.slice(0, 12)
  const workers = Array.from({ length: 3 }, async () => {
    while (queue.length) {
      const model = queue.shift()
      const r = await tryChat(c, model)
      if (r.ok) out.usable.push({ model, ms: r.ms, content: r.content, tools: r.tools, reasoning: r.reasoning })
      else out.rejected.push({ model, status: r.status, detail: r.detail })
    }
  })
  await Promise.all(workers)
  out.ok = out.usable.length > 0
  return out
}

const results = []
const queue = targets.slice()
const workers = Array.from({ length: Math.max(1, CONC) }, async () => {
  while (queue.length) {
    const c = queue.shift()
    const r = await probe(c)
    results.push(r)
    const tag = r.ok ? '✅' : '❌'
    const best = r.usable.sort((a, b) => a.ms - b.ms)[0]
    console.log(
      tag,
      r.id.padEnd(16),
      ('列表' + String(r.listStatus ?? '-')).padEnd(9),
      ('可用' + r.usable.length + '/' + (r.usable.length + r.rejected.length)).padEnd(11),
      best ? `${best.ms}ms "${best.content}"` : (r.rejected[0]?.detail ?? r.note ?? '').slice(0, 46),
    )
  }
})
await Promise.all(workers)

const usable = results.filter((r) => r.ok).sort((a, b) => b.usable.length - a.usable.length)
console.log(`\n=== 可用端点 ${usable.length}/${results.length} ===`)
for (const r of usable) {
  console.log(`\n${r.id}（${r.tier}，${r.keyed ? '占位 key' : '匿名'}）— ${r.usable.length} 个模型可跑`)
  for (const u of r.usable) console.log(`   ${u.model.padEnd(46)} ${String(u.ms) + 'ms'} ${u.tools ? '[tools]' : ''}${u.reasoning ? '[reasoning]' : ''}`)
}
writeFileSync(OUT, JSON.stringify(results, null, 2))
console.log(`\n明细: ${OUT}`)
