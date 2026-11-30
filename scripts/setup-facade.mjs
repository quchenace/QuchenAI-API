/**
 * 收敛为「单一门面模型 + 统一记忆」的线上配置。
 * - 只对外暴露 QuChen-v1.1-pro
 * - 内部首选 deepseek-v4.1-flash，其次质量最优
 * - 开启会话粘性与历史归一化
 */
import { loadConfig, saveConfig, paths } from '../src/core.mjs'

const cfg = loadConfig()

cfg.facade = {
  enabled: true,
  modelId: 'QuChen-v1.1-pro',
  displayName: 'QuChen v1.1 Pro',
  description: '统一门面：自动选用当前可用的最强上游模型（优先 DeepSeek V4.1 Flash）。',
  preferred: [
    'deepseek-v4\\.1-flash',
    'deepseek-v4-flash',
    'deepseek-v4-pro',
    'deepseek',
    'nemotron-3-ultra',
    'particle-1',
    'gpt-oss-120b',
    'qwen3\\.5-397',
    'qwen3\\.6-35',
    'llama-3_3-70b|llama-3\\.3-70b',
    'nemotron-3\\.5-super',
  ],
  avoid: ['lfm-|1\\.7b|nano|\\bmini\\b|\\blite\\b|lightning|laguna-xs|0\\.6b|guard'],
}

cfg.memory = {
  ...cfg.memory,
  sticky: true,
  stickyTtlMs: 30 * 60 * 1000,
  maxSessions: 200,
  sanitize: true,
  contextGuardRatio: 0.8,
  bindings: cfg.memory?.bindings ?? {},
}

saveConfig(cfg)

console.log('门面模型:', cfg.facade.modelId)
console.log('首选顺序:', cfg.facade.preferred.slice(0, 5).join(' → ') + ' → …')
console.log('记忆:', JSON.stringify({
  sticky: cfg.memory.sticky, ttlMin: cfg.memory.stickyTtlMs / 60000, maxSessions: cfg.memory.maxSessions,
  sanitize: cfg.memory.sanitize, contextGuard: cfg.memory.contextGuardRatio,
}))
const enabled = Object.values(cfg.upstreams).filter((u) => u.enabled !== false)
console.log('内部可用模型:', enabled.reduce((n, u) => n + u.models.length, 0), '个，来自', enabled.map((u) => u.id).join(', '))
console.log('配置:', paths.config)
