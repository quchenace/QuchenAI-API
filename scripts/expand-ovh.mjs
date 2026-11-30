/**
 * 把 OVH 的全部对话模型（含 DeepSeek-V4.1-Flash-1017）纳入池中，
 * 标记为「未测」，交给额度再生守护逐个试活。
 * 这样首选 deepseek-v4.1-flash 才有机会命中。
 */
import { loadConfig, saveConfig, paths } from '../src/core.mjs'

const cfg = loadConfig()

/** 非对话模型：TTS/ASR/图像/embedding/安全审核/翻译/摘要，全部排除。 */
const NON_CHAT = /(whisper|tts|asr|speech|audio|embed|image|vision-ocr|stable-diffusion|sdxl|nvr-tts|guard|safety|summarise|extract|translate|mt2|lyria|clip|vid-|rerank)/i

const up = cfg.upstreams.ovh
if (!up) { console.log('没有 ovh 上游'); process.exit(1) }

let list = []
try {
  const res = await fetch('https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models', { signal: AbortSignal.timeout(25000) })
  const json = await res.json()
  const raw = Array.isArray(json) ? json : (json.data ?? json.models ?? [])
  list = raw.map((m) => (typeof m === 'string' ? m : (m?.id ?? m?.name))).filter(Boolean)
} catch (error) {
  console.log('拉取 OVH 模型列表失败，用内置清单:', String(error?.message || error).slice(0, 60))
}

if (!list.length) {
  list = [
    'solaria-3', 'clef-flash', 'nemotron3-nano-30b', 'nemotron3-omni-30b', 'Qwen3.6-27B',
    'Meta-Llama-3_3-70B-Instruct', 'Qwen3.5-397B-A17B', 'DeepSeek-V4.1-Flash-1017',
    'Olala-v1.0-mini-7A1B', 'gemma-4-26b-a4b', 'qwen3-vl-30b-a3b', 'gpt-oss-120b',
    'Qwen3.5-9B', 'laguna-xs-2.1', 'qwen3.6-35b-a3b',
  ]
}

const chat = list.filter((m) => !NON_CHAT.test(m))

// 保留已有状态，新增的标记未测
const existing = up.modelState ?? {}
const models = chat.map((id) => {
  const prev = up.models?.find((m) => m.id === id)
  return {
    id,
    name: prev?.name ?? `${id}（ovh）`,
    contextWindow: prev?.contextWindow ?? 131072,
    maxTokens: prev?.maxTokens ?? 8192,
    supportsTools: prev?.supportsTools ?? false,
  }
})

// deepseek 排最前，方便首选命中
models.sort((a, b) => {
  const score = (id) => (/deepseek/i.test(id) ? 0 : /nemotron-3-ultra|397b|120b|70b|particle/i.test(id) ? 1 : 2)
  return score(a.id) - score(b.id)
})

up.models = models
up.modelState = existing
up.enabled = true
saveConfig(cfg)

console.log(`OVH 池已更新：${models.length} 个对话模型（共拉取 ${list.length} 个，过滤掉 ${list.length - chat.length} 个非对话）`)
console.log('deepseek 相关:', models.filter((m) => /deepseek/i.test(m.id)).map((m) => m.id).join(', ') || '(无)')
console.log('前 6:', models.slice(0, 6).map((m) => m.id).join(', '))
console.log('配置:', paths.config)
