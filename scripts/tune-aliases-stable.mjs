/**
 * 按实测稳定性收敛别名：把会 IP 限速的来源从主路径挪到兜底位。
 */
import { loadConfig, saveConfig, paths } from '../src/core.mjs'

const cfg = loadConfig()

cfg.aliases = {
  ...cfg.aliases,
  // 稳定主力：火山方舟订阅端点
  'deepseek-v4.1-flash': ['ark-plan/deepseek-v4.1-flash', 'ark-plan/deepseek-v4-flash', 'kilo/kilo-auto/free', 'pollinations/openai-fast', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'deepseek-v4.1-flash-think': ['ark-plan/deepseek-v4.1-flash', 'ark-plan/deepseek-v4-pro', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free'],
  'deepseek-v4.1-flash-economy': ['ark-plan/deepseek-v4.1-flash-economy', 'ark-plan/deepseek-v4.1-flash'],
  'deepseek-v4-pro': ['ark-plan/deepseek-v4-pro', 'ark-plan/deepseek-latest', 'ark-plan/deepseek-v4-flash'],
  'deepseek': ['ark-plan/deepseek-v4-flash', 'ark-plan/deepseek-latest', 'kilo/kilo-auto/free', 'pollinations/openai-fast', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'deepseek-flash': ['ark-plan/deepseek-v4-flash', 'ark-plan/deepseek-v4.1-flash', 'kilo/kilo-auto/free', 'ovh/DeepSeek-V4.1-Flash-1017'],
  'doubao': ['ark-plan/doubao-seed-evolving', 'ark-plan/doubao-seed-2.1-pro', 'ark-plan/doubao-seed-2.0-mini', 'ark-plan/doubao-seed-2.1-lite'],
  'kimi': ['ark-plan/kimi-k3', 'ark-plan/kimi-k2.8-preview', 'ark-plan/kimi-latest', 'ark-plan/kimi-k2.7-code'],
  'glm': ['ark-plan/glm-5.3-flash', 'ark-plan/glm-latest', 'ark-plan/glm-5.3'],
  // OVH 会 IP 限速：降为兜底，kilo 提前
  'qwen': ['kilo/kilo-auto/small', 'kilo/baidu/ernie-5.5-flash-preview:free', 'ovh/qwen3.6-35b-a3b', 'ovh/Qwen3.8-27B'],
  'oss': ['kilo/openrouter/free', 'kilo/kilo-auto/free', 'ovh/gpt-oss-120b', 'ovh/gpt-oss-20b'],
  'mistral': ['kilo/kilo-auto/free', 'ovh/Mistral-Small-3.2-24B-Instruct-2506'],
  'free': ['kilo/kilo-auto/free', 'kilo/kilo-auto/small', 'kilo/baidu/ernie-5.5-flash-preview:free', 'pollinations/openai-fast', 'ovh/qwen3.6-35b-a3b'],
  'qai-auto': ['auto'],
  'auto': ['auto'],
}

// OVH 当前在限速窗口：直接置冷却，让它先别拖慢请求
const ovh = cfg.upstreams.ovh
if (ovh) {
  ovh.health = { failStreak: 3, cooldownUntil: Date.now() + 30 * 60 * 1000, lastFailAt: Date.now(), lastOkAt: ovh.health?.lastOkAt ?? 0 }
}

saveConfig(cfg)
console.log('别名已按稳定性重排:', Object.keys(cfg.aliases).length, '条')
console.log('OVH 已置 30 分钟冷却（IP 限速窗口），到时自动恢复')
console.log('配置:', paths.config)
