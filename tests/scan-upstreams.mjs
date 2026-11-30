/**
 * 上游实测扫描：对候选来源做「模型列表 + 一次最小推理」探测，
 * 记录状态、延迟、是否匿名可用、返回内容是否合法，供接入决策。
 *
 * 用法: node tests/scan-upstreams.mjs [--chat] [--json out.json]
 *   不带 --chat 只探模型列表（便宜、快）；带 --chat 额外打一次最小推理（更准、更慢）。
 */
import { writeFileSync } from 'node:fs'

const DO_CHAT = process.argv.includes('--chat')
const OUT = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null

/** 候选来源：base = OpenAI 兼容根；models = 列表路径（相对 base 或绝对）。 */
const CANDIDATES = [
  // —— 匿名可用（无 key）——
  { id: 'pollinations', base: 'https://text.pollinations.ai/openai', models: 'https://text.pollinations.ai/models', chatPath: '', model: 'openai-fast', auth: 'none' },
  { id: 'pollinations-v1', base: 'https://text.pollinations.ai/openai/v1', models: 'https://text.pollinations.ai/models', chatPath: '/chat/completions', model: 'openai-fast', auth: 'none' },
  { id: 'ovh-kepler', base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', models: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models', chatPath: '/chat/completions', model: 'Meta-Llama-3_3-70B-Instruct', auth: 'none' },
  { id: 'kilo-free', base: 'https://api.kilocode.ai/api/openai/v1', models: 'https://api.kilocode.ai/api/openai/v1/models', chatPath: '/chat/completions', model: 'kilo-auto/free', auth: 'none' },
  { id: 'puter', base: 'https://api.puter.com/ai/openai/v1', models: 'https://api.puter.com/ai/openai/v1/models', chatPath: '/chat/completions', model: 'gpt-4o-mini', auth: 'none' },
  { id: 'duckduckgo', base: 'https://duckduckgo.com/duckchat/v1', models: null, chatPath: '/chat', model: 'gpt-4o-mini', auth: 'ddg' },
  { id: 'aihorde', base: 'https://aihorde.net/api/v2', models: null, chatPath: null, model: '', auth: 'none' },

  // —— 需 key 但通常有免费额度 ——
  { id: 'openrouter', base: 'https://openrouter.ai/api/v1', models: 'https://openrouter.ai/api/v1/models', chatPath: '/chat/completions', model: 'deepseek/deepseek-chat:free', auth: 'bearer' },
  { id: 'groq', base: 'https://api.groq.com/openai/v1', models: 'https://api.groq.com/openai/v1/models', chatPath: '/chat/completions', model: 'llama-3.3-70b-versatile', auth: 'bearer' },
  { id: 'cerebras', base: 'https://api.cerebras.ai/v1', models: 'https://api.cerebras.ai/v1/models', chatPath: '/chat/completions', model: 'llama-3.3-70b', auth: 'bearer' },
  { id: 'nvidia', base: 'https://integrate.api.nvidia.com/v1', models: 'https://integrate.api.nvidia.com/v1/models', chatPath: '/chat/completions', model: 'meta/llama-3.1-70b-instruct', auth: 'bearer' },
  { id: 'mistral', base: 'https://api.mistral.ai/v1', models: 'https://api.mistral.ai/v1/models', chatPath: '/chat/completions', model: 'mistral-small-latest', auth: 'bearer' },
  { id: 'together', base: 'https://api.together.xyz/v1', models: 'https://api.together.xyz/v1/models', chatPath: '/chat/completions', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', auth: 'bearer' },
  { id: 'gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', models: 'https://generativelanguage.googleapis.com/v1beta/openai/models', chatPath: '/chat/completions', model: 'gemini-2.5-flash', auth: 'bearer' },
  { id: 'github', base: 'https://models.github.ai/inference', models: 'https://models.github.ai/catalog/models', chatPath: '/chat/completions', model: 'openai/gpt-4o-mini', auth: 'bearer' },
  { id: 'deepseek', base: 'https://api.deepseek.com/v1', models: 'https://api.deepseek.com/v1/models', chatPath: '/chat/completions', model: 'deepseek-chat', auth: 'bearer' },
  { id: 'fireworks', base: 'https://api.fireworks.ai/inference/v1', models: 'https://api.fireworks.ai/inference/v1/models', chatPath: '/chat/completions', model: 'accounts/fireworks/models/llama-v3p3-70b-instruct', auth: 'bearer' },
  { id: 'hyperbolic', base: 'https://api.hyperbolic.xyz/v1', models: 'https://api.hyperbolic.xyz/v1/models', chatPath: '/chat/completions', model: 'meta-llama/Llama-3.3-70B-Instruct', auth: 'bearer' },
  { id: 'sambanova', base: 'https://api.sambanova.ai/v1', models: 'https://api.sambanova.ai/v1/models', chatPath: '/chat/completions', model: 'Meta-Llama-3.3-70B-Instruct', auth: 'bearer' },
  { id: 'glhf', base: 'https://glhf.chat/api/openai/v1', models: 'https://glhf.chat/api/openai/v1/models', chatPath: '/chat/completions', model: 'hf:meta-llama/Llama-3.3-70B-Instruct', auth: 'bearer' },
  { id: 'novita', base: 'https://api.novita.ai/v3/openai', models: 'https://api.novita.ai/v3/openai/models', chatPath: '/chat/completions', model: 'meta-llama/llama-3.3-70b-instruct', auth: 'bearer' },
  { id: 'nebius', base: 'https://api.studio.nebius.ai/v1', models: 'https://api.studio.nebius.ai/v1/models', chatPath: '/chat/completions', model: 'meta-llama/Llama-3.3-70B-Instruct', auth: 'bearer' },
  { id: 'scaleway', base: 'https://api.scaleway.ai/v1', models: 'https://api.scaleway.ai/v1/models', chatPath: '/chat/completions', model: 'llama-3.3-70b-instruct', auth: 'bearer' },
  { id: 'deepinfra', base: 'https://api.deepinfra.com/v1/openai', models: 'https://api.deepinfra.com/v1/openai/models', chatPath: '/chat/completions', model: 'meta-llama/Meta-Llama-3.1-70B-Instruct', auth: 'bearer' },
  { id: 'huggingface', base: 'https://router.huggingface.co/v1', models: 'https://router.huggingface.co/v1/models', chatPath: '/chat/completions', model: 'meta-llama/Llama-3.3-70B-Instruct', auth: 'bearer' },
  { id: 'siliconflow', base: 'https://api.siliconflow.cn/v1', models: 'https://api.siliconflow.cn/v1/models', chatPath: '/chat/completions', model: 'Qwen/Qwen2.5-7B-Instruct', auth: 'bearer' },
  { id: 'modelscope', base: 'https://api-inference.modelscope.cn/v1', models: 'https://api-inference.modelscope.cn/v1/models', chatPath: '/chat/completions', model: 'Qwen/Qwen2.5-7B-Instruct', auth: 'bearer' },
  { id: 'dashscope', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models', chatPath: '/chat/completions', model: 'qwen-plus', auth: 'bearer' },
  { id: 'zhipu', base: 'https://open.bigmodel.cn/api/paas/v4', models: 'https://open.bigmodel.cn/api/paas/v4/models', chatPath: '/chat/completions', model: 'glm-4-flash', auth: 'bearer' },
  { id: 'moonshot', base: 'https://api.moonshot.cn/v1', models: 'https://api.moonshot.cn/v1/models', chatPath: '/chat/completions', model: 'moonshot-v1-8k', auth: 'bearer' },
  { id: 'xai', base: 'https://api.x.ai/v1', models: 'https://api.x.ai/v1/models', chatPath: '/chat/completions', model: 'grok-3-mini', auth: 'bearer' },
  { id: 'perplexity', base: 'https://api.perplexity.ai', models: null, chatPath: '/chat/completions', model: 'sonar', auth: 'bearer' },
  { id: 'chutes', base: 'https://llm.chutes.ai/v1', models: 'https://llm.chutes.ai/v1/models', chatPath: '/chat/completions', model: 'deepseek-ai/DeepSeek-V3', auth: 'bearer' },
  { id: 'ai21', base: 'https://api.ai21.com/studio/v1', models: null, chatPath: '/chat/completions', model: 'jamba-large-1.7', auth: 'bearer' },
  { id: 'upstage', base: 'https://api.upstage.ai/v1', models: 'https://api.upstage.ai/v1/models', chatPath: '/chat/completions', model: 'solar-pro', auth: 'bearer' },
  { id: 'friendli', base: 'https://api.friendli.ai/serverless/v1', models: 'https://api.friendli.ai/serverless/v1/models', chatPath: '/chat/completions', model: 'meta-llama-3.1-70b-instruct', auth: 'bearer' },
  { id: 'cloudflare', base: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT/ai/v1', models: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT/ai/v1/models', chatPath: '/chat/completions', model: '@cf/meta/llama-3.1-8b-instruct', auth: 'bearer' },
  { id: 'anthropic', base: 'https://api.anthropic.com/v1', models: null, chatPath: '/messages', model: 'claude-3-5-haiku-latest', auth: 'x-api-key' },

  // —— 本机 ——
  { id: 'ollama', base: 'http://127.0.0.1:11434/v1', models: 'http://127.0.0.1:11434/v1/models', chatPath: '/chat/completions', model: 'qwen2.5:7b', auth: 'none' },
  { id: 'lmstudio', base: 'http://127.0.0.1:1234/v1', models: 'http://127.0.0.1:1234/v1/models', chatPath: '/chat/completions', model: 'local-model', auth: 'none' },
  { id: 'llamafile', base: 'http://127.0.0.1:8080/v1', models: 'http://127.0.0.1:8080/v1/models', chatPath: '/chat/completions', model: 'local', auth: 'none' },
  { id: 'vllm', base: 'http://127.0.0.1:8000/v1', models: 'http://127.0.0.1:8000/v1/models', chatPath: '/chat/completions', model: 'local', auth: 'none' },
  { id: 'jan', base: 'http://127.0.0.1:1337/v1', models: 'http://127.0.0.1:1337/v1/models', chatPath: '/chat/completions', model: 'local', auth: 'none' },
]

const TIMEOUT = 12000

function headersFor(cand) {
  const h = { 'content-type': 'application/json', accept: 'application/json' }
  if (cand.auth === 'bearer' && process.env.SCAN_KEY) h.authorization = `Bearer ${process.env.SCAN_KEY}`
  if (cand.auth === 'x-api-key' && process.env.SCAN_KEY) h['x-api-key'] = process.env.SCAN_KEY
  return h
}

async function probe(cand) {
  const out = { id: cand.id, modelsStatus: null, modelCount: null, chatStatus: null, latencyMs: null, sample: null, note: '' }
  const t0 = Date.now()
  if (cand.models) {
    try {
      const res = await fetch(cand.models, { headers: headersFor(cand), signal: AbortSignal.timeout(TIMEOUT) })
      out.modelsStatus = res.status
      const ct = res.headers.get('content-type') ?? ''
      const text = await res.text()
      if (ct.includes('json')) {
        let json = null
        try { json = JSON.parse(text) } catch { out.note = 'JSON 解析失败' }
        const list = Array.isArray(json) ? json : (json?.data ?? json?.models ?? [])
        out.modelCount = list.length
        if (list.length) out.note += ` 首个:${(list[0]?.id ?? list[0]?.name ?? '?')}`
      } else {
        out.note = `非 JSON (${ct.split(';')[0]}) ${text.slice(0, 40).replace(/\s+/g, ' ')}`
      }
    } catch (error) { out.modelsStatus = 0; out.note = String(error?.message || error).slice(0, 80) }
  }
  if (DO_CHAT && cand.chatPath) {
    try {
      const url = cand.base.replace(/\/+$/, '') + cand.chatPath
      const body = cand.auth === 'x-api-key'
        ? { model: cand.model, max_tokens: 16, messages: [{ role: 'user', content: '只回复 OK' }] }
        : { model: cand.model, max_tokens: 16, messages: [{ role: 'user', content: '只回复 OK' }] }
      const tc = Date.now()
      const res = await fetch(url, { method: 'POST', headers: headersFor(cand), body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT) })
      out.chatStatus = res.status
      out.latencyMs = Date.now() - tc
      const text = await res.text()
      if (res.ok) {
        try {
          const j = JSON.parse(text)
          out.sample = String(j?.choices?.[0]?.message?.content ?? j?.content?.[0]?.text ?? '').slice(0, 40)
        } catch { out.sample = '非JSON:' + text.slice(0, 40).replace(/\s+/g, ' ') }
      } else out.sample = text.slice(0, 80).replace(/\s+/g, ' ')
    } catch (error) { out.chatStatus = 0; out.sample = String(error?.message || error).slice(0, 80) }
  }
  out.totalMs = Date.now() - t0
  return out
}

const results = []
const queue = CANDIDATES.slice()
const workers = Array.from({ length: 8 }, async () => {
  while (queue.length) {
    const cand = queue.shift()
    results.push(await probe(cand))
  }
})
await Promise.all(workers)

results.sort((a, b) => (b.chatStatus === 200) - (a.chatStatus === 200) || (a.id < b.id ? -1 : 1))
console.log('来源'.padEnd(18), '模型列表'.padEnd(10), '模型数'.padEnd(6), '推理'.padEnd(8), '延迟', '备注')
for (const r of results) {
  console.log(
    r.id.padEnd(18),
    String(r.modelsStatus ?? '-').padEnd(10),
    String(r.modelCount ?? '-').padEnd(6),
    String(r.chatStatus ?? '-').padEnd(8),
    (r.latencyMs != null ? r.latencyMs + 'ms' : '-').padEnd(7),
    (r.sample ?? '') + (r.note ? ' | ' + r.note : ''),
  )
}
const usable = results.filter((r) => r.chatStatus === 200)
console.log(`\n匿名/现有凭据可真跑: ${usable.length} 个 -> ${usable.map((r) => r.id).join(', ') || '无'}`)
if (OUT) { writeFileSync(OUT, JSON.stringify(results, null, 2)); console.log('明细已写入', OUT) }
