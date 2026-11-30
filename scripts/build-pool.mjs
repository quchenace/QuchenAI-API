/**
 * 用实测清单重建上游池：只写「当前真的能跑」的模型，并按延迟排序。
 * 同时写入 tier 标签，供 pickCandidates 做「不降智」优先。
 */
import { readFileSync, existsSync } from 'node:fs'
import { loadConfig, saveConfig, templateUpstream, paths } from '../src/core.mjs'

const cfg = loadConfig()
const precise = existsSync('docs/precise.json') ? JSON.parse(readFileSync('docs/precise.json', 'utf8')) : {}

/** tier：frontier = 大模型；balanced = 中等；small = 小模型 */
const TIER = {
  'ovh': 'frontier',
  'kilo': 'balanced',
  'pollinations': 'small',
}

/** 已知质量较高、值得排前面的模型（不降智）。 */
const QUALITY_BOOST = [
  /deepseek-v4|deepseek-v3/i,
  /nemotron-3-ultra|nemotron-3-5-super/i,
  /gpt-oss-120b/i,
  /qwen3\.5-397|qwen3\.6-35|Qwen3\.5-397/i,
  /particle-1/i,
  /ernie-5\.5/i,
  /openai-fast/i,
]

function qualityScore(id) {
  let n = 0
  for (const re of QUALITY_BOOST) if (re.test(id)) n++
  if (/mini|small|nano|1\.7b|1b|0\.6b|lite/i.test(id)) n -= 2
  return n
}

for (const [id, data] of Object.entries(precise)) {
  if (!data.usable?.length) continue
  const base = templateUpstream(id)
  const models = data.usable
    .map((u) => ({
      id: u.id,
      name: `${u.id}（${id}）`,
      contextWindow: 131072,
      maxTokens: 8192,
      supportsTools: u.tools ?? false,
      lastMs: u.ms,
      quality: qualityScore(u.id),
    }))
    // 质量高的排前，同质量按延迟
    .sort((a, b) => b.quality - a.quality || a.lastMs - b.lastMs)
    .map(({ lastMs, quality, ...rest }) => rest)

  cfg.upstreams[id] = {
    ...base,
    enabled: true,
    keys: [],
    tier: TIER[id] ?? 'balanced',
    models,
    discoveredAt: Date.now(),
    health: { failStreak: 0, cooldownUntil: 0, lastOkAt: 0, lastFailAt: 0 },
    modelState: cfg.upstreams[id]?.modelState ?? {},
  }
  console.log(`${id}（${TIER[id] ?? 'balanced'}）: ${models.length} 个模型 —— ${models.slice(0, 4).map((m) => m.id).join(', ')}`)
}

/* 别名：全部走匿名池，并把「质量高」的排前面（不降智） */
const pool = []
for (const [id, up] of Object.entries(cfg.upstreams)) {
  if (up.enabled === false) continue
  for (const m of up.models ?? []) pool.push(`${id}/${m.id}`)
}
const pick = (re, limit = 4) => pool.filter((t) => re.test(t)).slice(0, limit)

cfg.aliases = {
  'qai-smart': ['auto'],
  'qai-auto': ['auto'],
  'auto': ['auto'],
  'deepseek-v4.1-flash': [...pick(/deepseek-v4\.1|deepseek-v4-flash/i), ...pick(/nemotron-3-ultra/i, 1), ...pick(/openai-fast/i, 1)],
  'deepseek-v4.1-flash-think': [...pick(/nemotron-3-ultra|nemotron-3-5-super/i, 2), ...pick(/deepseek-v4/i, 1), ...pick(/flint/i, 1)],
  'deepseek-v4-pro': [...pick(/nemotron-3-ultra|particle-1/i, 2), ...pick(/deepseek/i, 2)],
  'deepseek': [...pick(/deepseek/i, 3), ...pick(/nemotron-3-ultra/i, 1), ...pick(/openai-fast/i, 1)],
  'deepseek-flash': [...pick(/deepseek/i, 3), ...pick(/openai-fast/i, 1)],
  'kimi': [...pick(/flint|particle-1/i, 2), ...pick(/nemotron-3-ultra/i, 1), ...pick(/openai-fast/i, 1)],
  'glm': [...pick(/nemotron-3-ultra|particle-1/i, 2), ...pick(/qwen3|llama-3_3/i, 2), ...pick(/openai-fast/i, 1)],
  'qwen': [...pick(/qwen/i, 3), ...pick(/nemotron-3.5/i, 1), ...pick(/openai-fast/i, 1)],
  'llama': [...pick(/llama|laguna/i, 3), ...pick(/openai-fast/i, 1)],
  'oss': [...pick(/gpt-oss/i, 2), ...pick(/openrouter\/free/i, 1), ...pick(/kilo-auto\/free/i, 1)],
  'free': [...pick(/kilo-auto\/free|particle-1|gloss|gpt-oss/i, 2), ...pick(/openai-fast/i, 1), ...pick(/reader/i, 1)],
}

// 去重 + 去掉空别名
for (const [k, v] of Object.entries(cfg.aliases)) {
  const uniq = [...new Set(v.filter(Boolean))]
  cfg.aliases[k] = uniq.length ? uniq : ['auto']
}

saveConfig(cfg)

const enabled = Object.values(cfg.upstreams).filter((u) => u.enabled !== false)
console.log('\n启用上游:', enabled.map((u) => `${u.id}[${u.tier ?? '-'}](${u.models.length})`).join(', '))
console.log('模型池总数:', enabled.reduce((n, u) => n + u.models.length, 0))
console.log('别名:', Object.keys(cfg.aliases).length, '条')
for (const [k, v] of Object.entries(cfg.aliases)) console.log(' ', k.padEnd(26), '→', v.join(' → '))
console.log('\n配置:', paths.config)
