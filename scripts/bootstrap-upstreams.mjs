/**
 * 装机脚本：把已实测可用的来源写进 ~/.dsh/quchenai/config.json。
 * - ark-plan：从本机凭据库取火山方舟订阅凭证（18 个模型）
 * - kilo / ovh / pollinations：匿名免费
 * 幂等：重复执行只会补 key 与启用，不会重复塞模型。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const { loadConfig, saveConfig, templateUpstream, paths } = await import('../src/core.mjs')
const { probeUpstream } = await import('../src/probe.mjs')

const cfg = loadConfig()

/* 1. 火山方舟订阅凭证 */
const credFile = process.env.CRED_FILE || join(homedir(), '.dsh', '.credentials.yaml')
let arkKey = null
try { arkKey = (readFileSync(credFile, 'utf8').match(/ark-[A-Za-z0-9_\-]{10,}/) ?? [])[0] } catch { /* 无凭据库 */ }

const ARK_MODELS = [
  'deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy', 'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-latest',
  'doubao-seed-evolving', 'doubao-seed-2.1-pro', 'doubao-seed-2.1-turbo', 'doubao-seed-2.1-lite', 'doubao-seed-2.0-mini',
  'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.8-preview', 'kimi-latest',
  'glm-5.3', 'glm-5.3-flash', 'glm-latest', 'ark-code-latest',
]

if (arkKey) {
  const base = templateUpstream('ark-plan')
  cfg.upstreams['ark-plan'] = {
    ...base,
    enabled: true,
    keys: [{ value: arkKey, label: '火山方舟 订阅凭证（本机凭据库）', addedAt: Date.now(), failCount: 0, cooldownUntil: 0 }],
    models: ARK_MODELS.map((id) => ({ id, name: id, contextWindow: 131072, maxTokens: 8192 })),
  }
  console.log(`ark-plan: 已写入 ${ARK_MODELS.length} 个模型（key 前缀 ${arkKey.slice(0, 8)}…）`)
} else {
  console.log('ark-plan: 未找到订阅凭证，跳过')
}

/* 2. 匿名免费来源：用 probe 结果只保留真能跑的模型 */
const ANON = [
  { id: 'kilo', expect: null },
  { id: 'ovh', expect: null },
]

for (const spec of ANON) {
  const base = templateUpstream(spec.id)
  const existing = cfg.upstreams[spec.id]
  const merged = { ...base, ...(existing ?? {}), enabled: true, keys: [] }
  // 先按模板 hints 探测，再把真实可用清单写回
  const result = await probeUpstream({ ...merged, models: base.models.map((m) => ({ id: m.id })) }, { limit: base.models.length, concurrency: 4, timeoutMs: 20000 })
  if (result.usable.length) {
    merged.models = result.usable.map((u) => ({ id: u.id, name: u.name, contextWindow: 131072, maxTokens: 8192, supportsTools: u.supportsTools }))
    // 保留清单里还没探到的（下次请求会自己撞出来）
    for (const hint of base.models) {
      if (!merged.models.some((m) => m.id === hint.id)) merged.models.push({ ...hint, contextWindow: 131072, maxTokens: 8192 })
    }
    merged.discoveredAt = Date.now()
  } else {
    merged.models = base.models.map((m) => ({ ...m, contextWindow: 131072, maxTokens: 8192 }))
  }
  merged.health = { failStreak: 0, cooldownUntil: 0, lastOkAt: 0, lastFailAt: 0 }
  cfg.upstreams[spec.id] = merged
  console.log(`${spec.id}: 实测可用 ${result.usable.length}/${result.tried}，写回 ${merged.models.length} 个模型`)
}

/* 3. pollinations 保底 */
cfg.upstreams.pollinations = { ...(cfg.upstreams.pollinations ?? templateUpstream('pollinations')), enabled: true }

/* 4. 别名：保证前端请求 deepseek 家族时先命中真实订阅端点 */
const wantedAliases = (await import('../src/core.mjs')).DEFAULT_ALIASES
cfg.aliases = { ...cfg.aliases, ...wantedAliases }

saveConfig(cfg)
console.log('\n已写入', paths.config)

const enabled = Object.values(cfg.upstreams).filter((u) => u.enabled !== false)
console.log('启用上游:', enabled.map((u) => `${u.id}(${u.models.length})`).join(', '))
console.log('别名:', Object.keys(cfg.aliases).join(', '))
