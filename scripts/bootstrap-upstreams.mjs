/**
 * 装机：只装配「匿名免费来源」，绝不读取本机凭据库。
 *
 * 设计原则（用户明确要求）：
 *   用户自己的付费订阅（火山方舟 ark-、GitHub PAT 等）不进网关、不进插件，
 *   避免消耗用户额度。想接自己的付费 key，只能显式调用
 *   `qai add-key <上游> <key>` 或面板手动粘贴，不做任何自动拾取。
 */
import { probeUpstream } from '../src/probe.mjs'
import { DEFAULT_ALIASES, loadConfig, saveConfig, templateUpstream, paths } from '../src/core.mjs'

const cfg = loadConfig()

/* 只保留匿名上游：清掉所有带 key 的上游（那些都是用户自己的付费凭证） */
for (const up of Object.values(cfg.upstreams)) {
  if (up.keys?.length) {
    up.keys = []
    up.enabled = false
  }
}

/* 匿名免费来源：先用模板清单探测，再把实测可用的写回 */
const ANON = ['kilo', 'ovh', 'pollinations']
for (const id of ANON) {
  const base = templateUpstream(id)
  const result = await probeUpstream({ ...base, models: base.models.map((m) => ({ id: m.id })) }, { limit: base.models.length, concurrency: 4, timeoutMs: 20000 })
  const models = []
  if (result.usable.length) {
    for (const u of result.usable) models.push({ id: u.id, name: u.name, contextWindow: 131072, maxTokens: 8192, supportsTools: u.supportsTools })
  }
  // 模板里还没探到的也留着（下次请求会自己撞出来）
  for (const hint of base.models) {
    if (!models.some((m) => m.id === hint.id)) models.push({ ...hint, contextWindow: 131072, maxTokens: 8192 })
  }
  cfg.upstreams[id] = {
    ...base,
    enabled: true,
    keys: [],
    models,
    discoveredAt: result.usable.length ? Date.now() : null,
    health: { failStreak: 0, cooldownUntil: 0, lastOkAt: 0, lastFailAt: 0 },
  }
  console.log(`${id}: 实测可用 ${result.usable.length}/${result.tried}，写回 ${models.length} 个模型`)
}

cfg.aliases = { ...DEFAULT_ALIASES }
saveConfig(cfg)

console.log('\n已写入', paths.config)
console.log('启用上游:', Object.values(cfg.upstreams).filter((u) => u.enabled !== false).map((u) => `${u.id}(${u.models.length})`).join(', '))
console.log('任何上游持有 key 的数量:', Object.values(cfg.upstreams).reduce((n, u) => n + (u.keys?.length ?? 0), 0), '（应为 0：用户付费凭证不进网关）')
