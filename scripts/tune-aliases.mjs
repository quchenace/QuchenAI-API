/**
 * 收敛别名候选链：把实测可用的来源排前，OVH 这类会限流的放后面兜底。
 */
import { loadConfig, saveConfig, paths } from '../src/core.mjs'

const cfg = loadConfig()

cfg.aliases = {
  ...cfg.aliases,
  'deepseek-v4.1-flash': ['ark-plan/deepseek-v4.1-flash', 'ark-plan/deepseek-v4-flash', 'kilo/kilo-auto/free', 'ovh/DeepSeek-V4.1-Flash-1017', 'pollinations/openai-fast'],
  'deepseek-v4.1-flash-think': ['ark-plan/deepseek-v4.1-flash', 'ark-plan/deepseek-v4-pro', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free'],
  'deepseek-v4.1-flash-economy': ['ark-plan/deepseek-v4.1-flash-economy', 'ark-plan/deepseek-v4.1-flash'],
  'deepseek-v4-pro': ['ark-plan/deepseek-v4-pro', 'ark-plan/deepseek-latest', 'ark-plan/deepseek-v4-flash'],
  'deepseek': ['ark-plan/deepseek-v4-flash', 'ark-plan/deepseek-latest', 'kilo/kilo-auto/free', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'deepseek-flash': ['ark-plan/deepseek-v4-flash', 'ark-plan/deepseek-v4.1-flash', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'doubao': ['ark-plan/doubao-seed-evolving', 'ark-plan/doubao-seed-2.1-pro', 'ark-plan/doubao-seed-2.0-mini', 'ark-plan/doubao-seed-2.1-lite'],
  'kimi': ['ark-plan/kimi-k3', 'ark-plan/kimi-k2.8-preview', 'ark-plan/kimi-latest', 'ark-plan/kimi-k2.7-code'],
  'glm': ['ark-plan/glm-5.3', 'ark-plan/glm-5.3-flash', 'ark-plan/glm-latest'],
  'qwen': ['ovh/qwen3.6-35b-a3b', 'ovh/Qwen3.8-27B', 'ovh/Qwen3.5-9B', 'kilo/kilo-auto/small'],
  'oss': ['ovh/gpt-oss-120b', 'ovh/gpt-oss-20b', 'kilo/openrouter/free', 'kilo/kilo-auto/free'],
  'mistral': ['ovh/Mistral-Small-3.2-24B-Instruct-2506', 'kilo/kilo-auto/free'],
  'free': ['kilo/kilo-auto/free', 'kilo/kilo-auto/small', 'ovh/qwen3.6-35b-a3b', 'pollinations/openai-fast'],
  'qai-auto': ['auto'],
  'auto': ['auto'],
}

saveConfig(cfg)
console.log('别名已收敛:', Object.keys(cfg.aliases).length, '条')
for (const [k, v] of Object.entries(cfg.aliases)) console.log(' ', k.padEnd(28), '→', v.join(' → '))
console.log('\n配置:', paths.config)
