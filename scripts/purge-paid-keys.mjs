/**
 * 把用户自己的付费凭证（火山方舟 ark-）彻底从网关配置里摘掉：
 * - 删除 ark-plan 上游（含 key 与模型）
 * - 所有别名改走匿名免费来源
 * - 清掉本机留下的、含该 key 的派生产物
 * 幂等：重复执行无副作用。
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, saveConfig, paths } from '../src/core.mjs'

const cfg = loadConfig()
let removed = 0

/* 1. 删除 ark 系列上游，并把任何 ark 前缀的 key 从所有上游里清掉 */
for (const [id, up] of Object.entries(cfg.upstreams)) {
  const keys = (up.keys ?? []).filter((k) => {
    const v = typeof k === 'string' ? k : k?.value
    return !(typeof v === 'string' && v.startsWith('ark-'))
  })
  if (keys.length !== (up.keys ?? []).length) {
    up.keys = keys
    removed++
  }
  if (id === 'ark-plan' || /^ark/i.test(id)) {
    delete cfg.upstreams[id]
    removed++
  }
}

/* 2. 别名只保留匿名免费来源 */
cfg.aliases = {
  'deepseek-v4.1-flash': ['kilo/kilo-auto/free', 'ovh/DeepSeek-V4.1-Flash-1017', 'pollinations/openai-fast'],
  'deepseek-v4.1-flash-think': ['kilo/nvidia/nemotron-3-ultra-550b-a55b:free', 'kilo/kilo-auto/free', 'pollinations/openai-fast'],
  'deepseek-v4.1-flash-economy': ['kilo/kilo-auto/small', 'kilo/kilo-auto/free', 'pollinations/openai-fast'],
  'deepseek-v4-pro': ['kilo/nvidia/nemotron-3-ultra-550b-a55b:free', 'kilo/kilo-auto/free', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'deepseek': ['kilo/kilo-auto/free', 'ovh/DeepSeek-V4.1-Flash-1017', 'pollinations/openai-fast'],
  'deepseek-flash': ['kilo/kilo-auto/free', 'kilo/kilo-auto/small', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'doubao': ['kilo/kilo-auto/free', 'kilo/baidu/ernie-5.5-flash-preview:free', 'pollinations/openai-fast'],
  'kimi': ['kilo/kilo-auto/free', 'kilo/recursive/flint-v1.0:free', 'kilo/openrouter/free'],
  'glm': ['kilo/kilo-auto/free', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free', 'ovh/Qwen3.8-27B'],
  'qwen': ['kilo/kilo-auto/small', 'kilo/baidu/ernie-5.5-flash-preview:free', 'ovh/qwen3.6-35b-a3b', 'ovh/Qwen3.8-27B'],
  'oss': ['kilo/openrouter/free', 'kilo/kilo-auto/free', 'ovh/gpt-oss-120b', 'ovh/gpt-oss-20b'],
  'mistral': ['ovh/Mistral-Small-3.2-24B-Instruct-2506', 'kilo/kilo-auto/free'],
  'free': ['kilo/kilo-auto/free', 'kilo/kilo-auto/small', 'kilo/baidu/ernie-5.5-flash-preview:free', 'pollinations/openai-fast'],
  'qai-auto': ['auto'],
  'auto': ['auto'],
}

/* 3. 清掉含付费凭证的派生产物 */
const artifacts = [
  join(paths.home, 'docs', 'ark-plan-models.json'),
  'docs/ark-plan-models.json',
  'docs/harvest.json',
]
for (const file of artifacts) {
  if (existsSync(file)) {
    // harvest.json 只删 ark 相关行，其余保留
    if (file.endsWith('harvest.json')) {
      try {
        const rows = JSON.parse(readFileSync(file, 'utf8'))
        const kept = rows.filter((r) => !String(r.key ?? '').startsWith('ark-'))
        writeFileSync(file, JSON.stringify(kept, null, 2))
        console.log('已从 harvest.json 移除 ark 条目，保留', kept.length, '条')
      } catch { rmSync(file, { force: true }) }
    } else {
      rmSync(file, { force: true })
      console.log('已删除', file)
    }
  }
}

saveConfig(cfg)
console.log('\n变更:', removed, '处')
console.log('剩余上游:', Object.values(cfg.upstreams).filter((u) => u.enabled !== false).map((u) => u.id).join(', '))
console.log('剩余 key 总数:', Object.values(cfg.upstreams).reduce((n, u) => n + (u.keys?.length ?? 0), 0))
console.log('别名:', Object.keys(cfg.aliases).length, '条（全部走匿名免费源）')
console.log('配置:', paths.config)
