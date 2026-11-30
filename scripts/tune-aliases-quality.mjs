/**
 * 别名按「质量优先、深度足够」重建：
 *   - 每个别名给 6-12 个候选，保证一层挂了还有下一层
 *   - 排序：大模型优先（不降智）→ 同档按实测延迟
 *   - 小模型只做最后兜底，且绝不放在前排
 */
import { readFileSync, existsSync } from 'node:fs'
import { loadConfig, saveConfig, paths } from '../src/core.mjs'

const cfg = loadConfig()

/** 只看启用且有模型的来源。 */
const entries = []
const tierRank = { frontier: 0, balanced: 1, small: 2 }
for (const [id, up] of Object.entries(cfg.upstreams)) {
  if (up.enabled === false) continue
  if (up.auth !== 'none' && (up.keys?.length ?? 0) === 0) continue
  for (const m of up.models ?? []) {
    const st = (up.modelState ?? {})[m.id] ?? {}
    entries.push({
      key: `${id}/${m.id}`,
      id,
      model: m.id,
      tier: yTier(up, m),
      ms: st.lastMs ?? 9999,
      ok: st.ok ?? null,
      cooling: (st.cooldownUntil ?? 0) > Date.now(),
    })
  }
}

/** 上游 tier + 模型名里的规模线索，合成一个更细的档位。 */
function yTier(up, m) {
  const base = tierRank[up.tier ?? 'balanced'] ?? 1
  const id = m.id
  // 明显的“小模型”降级
  if (/lfm-|1\.7b|1b\b|0\.6b|nano|mini|small|lite|lightning|laguna-xs|ernie-5\.5-flash/i.test(id)) return base + 2
  // 明显的“大模型”升级
  if (/ultra|397b|120b|70b|particle-1|nemotron-3-ultra|super-vl|deepseek-v4/i.test(id)) return Math.max(0, base - 1)
  return base
}

/** 质量升序 → 延迟升序 → 冷却最后。 */
const byQuality = entries.slice().sort((a, b) =>
  a.cooling - b.cooling || a.tier - b.tier || a.ms - b.ms)

const match = (re) => byQuality.filter((e) => re.test(e.model) || re.test(e.key)).map((e) => e.key)

const deep = (primary, extra = [], limit = 10) => {
  const list = [...new Set([...primary, ...extra])]
  // 兜底：把质量最好的几个通用模型补进链尾，保证永远有下一手
  for (const e of byQuality) {
    if (list.length >= limit) break
    if (!list.includes(e.key)) list.push(e.key)
  }
  return list.slice(0, limit)
}

cfg.aliases = {
  // 智能路由：gateway 自己按 tier/延迟/额度挑
  'qai-smart': ['auto'],
  'qai-auto': ['auto'],
  'auto': ['auto'],

  // DeepSeek 家族
  'deepseek-v4.1-flash': deep([
    ...match(/deepseek-v4\.1|deepseek-v4-flash|deepseek/i),
    ...match(/nemotron-3-ultra|particle-1/),
    ...match(/gpt-oss-120b|qwen3\.5-397|qwen3\.6-35|llama-3_3-70b/i),
  ]),
  'deepseek-v4.1-flash-think': deep([
    ...match(/deepseek-v4/i),
    ...match(/nemotron-3-ultra|particle-1|flint/i),
    ...match(/gpt-oss-120b/i),
  ]),
  'deepseek-v4-pro': deep([
    ...match(/deepseek-v4-pro|deepseek-v4-flash|deepseek/i),
    ...match(/nemotron-3-ultra|particle-1/i),
  ]),
  'deepseek': deep([...match(/deepseek/i), ...match(/nemotron-3-ultra|particle-1/i)]),
  'deepseek-flash': deep([...match(/deepseek/i), ...match(/nemotron-3-ultra/i)]),

  // 其它家族
  'kimi': deep([...match(/kimi|moonshot/i), ...match(/flint|particle-1/), ...match(/nemotron-3-ultra/i)]),
  'glm': deep([...match(/glm/i), ...match(/nemotron-3-ultra|particle-1/)]),
  'qwen': deep([...match(/qwen/i), ...match(/nemotron/i)]),
  'llama': deep([...match(/llama|laguna/i), ...match(/qwen/i)]),
  'oss': deep([...match(/gpt-oss/i), ...match(/openrouter\/free|kilo-auto\/free/)]),
  'doubao': deep([...match(/doubao|ernie/i), ...match(/particle-1|nemotron-3-ultra/)]),
  'mistral': deep([...match(/mistral/i), ...match(/particle-1/)]),
  'free': deep([...match(/kilo-auto\/free/), ...match(/particle-1|gpt-oss-120b|deepseek/i)]),
}

// 空链兜底
for (const [k, v] of Object.entries(cfg.aliases)) {
  if (!v.length) cfg.aliases[k] = byQuality.slice(0, 6).map((e) => e.key)
}

saveConfig(cfg)

console.log('池内模型:', entries.length, '个')
console.log('质量排序前 8:')
for (const e of byQuality.slice(0, 8)) console.log(`  ${e.key.padEnd(48)} tier=${e.tier} ms=${e.ms}${e.cooling ? ' [冷却]' : ''}`)
console.log('\n别名（每个都带深度兜底）:')
for (const [k, v] of Object.entries(cfg.aliases)) {
  if (v[0] === 'auto') { console.log(' ', k.padEnd(26), '→ auto（网关智能路由）'); continue }
  console.log(' ', k.padEnd(26), '→', v.slice(0, 3).join(' → ') + (v.length > 3 ? ` → …(共 ${v.length})` : ''))
}
console.log('\n配置:', paths.config)
