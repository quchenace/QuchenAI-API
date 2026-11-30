/**
 * QuchenAI-API 核心：路径、配置、内置上游模板、密钥池。
 * 零依赖，只用 node: 内置模块。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** QuchenAI 数据目录：默认 ~/.dsh/quchenai（跟随 DSH home），可用 QUCHENAI_HOME 覆盖。 */
export function homeDir() {
  const env = process.env.QUCHENAI_HOME
  if (env && env.trim()) return resolve(env.trim().replace(/^~/, homedir()))
  const dsh = process.env.DSH_HOME && process.env.DSH_HOME.trim()
  if (dsh) return join(resolve(dsh.replace(/^~/, homedir())), 'quchenai')
  return join(homedir(), '.dsh', 'quchenai')
}

export const paths = {
  get home() { return homeDir() },
  get config() { return join(homeDir(), 'config.json') },
  get usage() { return join(homeDir(), 'usage.jsonl') },
  get log() { return join(homeDir(), 'qai.log') },
  get pid() { return join(homeDir(), 'qai.pid') },
  get backup() { return join(homeDir(), 'backup') },
}

export function ensureHome() {
  const dir = homeDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const backup = join(dir, 'backup')
  if (!existsSync(backup)) mkdirSync(backup, { recursive: true })
  return dir
}

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

/** 原子写：先写 .tmp 再 rename，避免半截配置。 */
export function writeJsonAtomic(file, value) {
  ensureHome()
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

export function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => typeof a === 'string' ? a : safeJson(a)).join(' ')}`
  try {
    ensureHome()
    appendFileSync(paths.log, line + '\n', 'utf8')
    if (statSync(paths.log).size > 8 * 1024 * 1024) writeFileSync(paths.log, '', 'utf8')
  } catch { /* 日志失败不影响服务 */ }
  if (process.env.QAI_QUIET !== '1') console.error(line)
}

export function safeJson(value) {
  try { return JSON.stringify(value) } catch { return String(value) }
}

export function newClientKey() {
  return 'qai-' + randomBytes(24).toString('base64url')
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

/* ------------------------------------------------------------------ *
 * 内置上游模板
 * 说明：全部是真实公开端点。"free" 表示无密钥或存在免费额度，
 * 不代表无限量；网关的职责是把多个来源池化、轮换、失败即换。
 * ------------------------------------------------------------------ */
export const TEMPLATES = {
  pollinations: {
    label: 'Pollinations（匿名/免费）',
    kind: 'openai',
    baseURL: 'https://text.pollinations.ai/openai',
    modelsURL: 'https://text.pollinations.ai/models',
    auth: 'none',
    free: true,
    modelsHint: [
      { id: 'openai', name: 'Pollinations openai' },
      { id: 'openai-fast', name: 'Pollinations openai-fast' },
      { id: 'openai-large', name: 'Pollinations openai-large' },
      { id: 'mistral', name: 'Pollinations mistral' },
      { id: 'deepseek', name: 'Pollinations deepseek' },
      { id: 'qwen-coder', name: 'Pollinations qwen-coder' },
    ],
    note: '匿名可用，有速率限制；适合兜底与测试。',
  },
  openrouter: {
    label: 'OpenRouter（免费模型池）',
    kind: 'openai',
    baseURL: 'https://openrouter.ai/api/v1',
    modelsURL: 'https://openrouter.ai/api/v1/models',
    auth: 'bearer',
    free: true,
    headers: { 'HTTP-Referer': 'http://127.0.0.1', 'X-Title': 'QuchenAI-API' },
    modelsHint: [
      { id: 'openrouter/free', name: 'OpenRouter Free Router' },
      { id: 'deepseek/deepseek-chat:free', name: 'DeepSeek Chat (free)' },
    ],
    note: ':free 结尾的模型免费，需注册 key。',
  },
  groq: {
    label: 'Groq（免费额度）',
    kind: 'openai',
    baseURL: 'https://api.groq.com/openai/v1',
    modelsURL: 'https://api.groq.com/openai/v1/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'llama-3.3-70b-versatile', name: 'Groq Llama 3.3 70B' }],
    note: '免费额度按天刷新。',
  },
  gemini: {
    label: 'Google Gemini（OpenAI 兼容）',
    kind: 'openai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelsURL: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }],
    note: 'AI Studio key 有免费额度。',
  },
  nvidia: {
    label: 'NVIDIA NIM（免费额度）',
    kind: 'openai',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    modelsURL: 'https://integrate.api.nvidia.com/v1/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'meta/llama-3.1-70b-instruct', name: 'NIM Llama 3.1 70B' }],
  },
  cerebras: {
    label: 'Cerebras（免费额度）',
    kind: 'openai',
    baseURL: 'https://api.cerebras.ai/v1',
    modelsURL: 'https://api.cerebras.ai/v1/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'llama-3.3-70b', name: 'Cerebras Llama 3.3 70B' }],
  },
  mistral: {
    label: 'Mistral（免费额度）',
    kind: 'openai',
    baseURL: 'https://api.mistral.ai/v1',
    modelsURL: 'https://api.mistral.ai/v1/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'mistral-large-latest', name: 'Mistral Large' }],
  },
  github: {
    label: 'GitHub Models',
    kind: 'openai',
    baseURL: 'https://models.github.ai/inference',
    modelsURL: 'https://models.github.ai/catalog/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'openai/gpt-4o-mini', name: 'GitHub Models gpt-4o-mini' }],
    note: 'PAT 直接当 key；免费但按账号限额。',
  },
  deepseek: {
    label: 'DeepSeek 官方',
    kind: 'openai',
    baseURL: 'https://api.deepseek.com/v1',
    modelsURL: 'https://api.deepseek.com/v1/models',
    auth: 'bearer',
    free: false,
    modelsHint: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
    note: '官方付费 key；作为质量兜底。',
  },
  together: {
    label: 'Together AI',
    kind: 'openai',
    baseURL: 'https://api.together.xyz/v1',
    modelsURL: 'https://api.together.xyz/v1/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', name: 'Together Llama 3.3 70B' }],
  },
  cloudflare: {
    label: 'Cloudflare Workers AI',
    kind: 'openai',
    baseURL: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1',
    modelsURL: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1/models',
    auth: 'bearer',
    free: true,
    modelsHint: [{ id: '@cf/meta/llama-3.1-8b-instruct', name: 'CF Llama 3.1 8B' }],
    note: '把 ACCOUNT_ID 换成你的账号 ID；每天免费额度。',
  },
  ollama: {
    label: '本机 Ollama',
    kind: 'openai',
    baseURL: 'http://127.0.0.1:11434/v1',
    modelsURL: 'http://127.0.0.1:11434/v1/models',
    auth: 'none',
    free: true,
    modelsHint: [{ id: 'qwen2.5:7b', name: 'Ollama qwen2.5:7b' }],
    note: '完全本地、无限量。',
  },
  lmstudio: {
    label: '本机 LM Studio',
    kind: 'openai',
    baseURL: 'http://127.0.0.1:1234/v1',
    modelsURL: 'http://127.0.0.1:1234/v1/models',
    auth: 'none',
    free: true,
    modelsHint: [{ id: 'local-model', name: 'LM Studio local' }],
  },
  anthropic: {
    label: 'Anthropic 官方协议上游',
    kind: 'anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    auth: 'x-api-key',
    free: false,
    modelsHint: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
  },
  custom: {
    label: '自定义 OpenAI 兼容上游',
    kind: 'openai',
    baseURL: 'http://127.0.0.1:4000/v1',
    auth: 'bearer',
    free: true,
    modelsHint: [],
  },
  // —— 实测可用的匿名免费来源（2026-11-30 本机验证）——
  kilo: {
    label: 'Kilo 免费网关（匿名）',
    kind: 'openai',
    baseURL: 'https://ai-gateway.kilo.ai/api/v1',
    modelsURL: 'https://ai-gateway.kilo.ai/api/v1/models',
    auth: 'none',
    free: true,
    modelsHint: [
      { id: 'kilo-auto/free', name: 'Kilo auto free' },
      { id: 'kilo-auto/small', name: 'Kilo auto small' },
      { id: 'particle-ai/particle-1:free', name: 'Particle-1 (free)' },
      { id: 'recursive/flint-v1.0:free', name: 'Flint v1.0 (free)' },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nemotron 3 Ultra (free)' },
      { id: 'nvidia/nemotron-3.5-super-vl:free', name: 'Nemotron 3.5 Super VL (free)' },
      { id: 'nvidia/nemotron-3.5-lightning:free', name: 'Nemotron 3.5 Lightning (free)' },
      { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', name: 'Nemotron 3 Nano Omni (free)' },
      { id: 'openrouter/free', name: 'OpenRouter free router' },
      { id: 'reflection/beam-free', name: 'Reflection Beam (free)' },
      { id: 'baidu/ernie-5.5-flash-preview:free', name: 'ERNIE 5.5 Flash (free)' },
    ],
    note: '匿名可用，464 个模型中 11 个 :free 可跑；按上游限流轮换。',
  },
  ovh: {
    label: 'OVH AI Endpoints（匿名）',
    kind: 'openai',
    baseURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    modelsURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models',
    auth: 'none',
    free: true,
    modelsHint: [
      { id: 'DeepSeek-V4.1-Flash-1017', name: 'OVH DeepSeek V4.1 Flash' },
      { id: 'Qwen3.5-397B-A17B', name: 'OVH Qwen3.5 397B' },
      { id: 'Mistral-Small-3.2-24B-Instruct-2506', name: 'OVH Mistral Small 3.2' },
      { id: 'gpt-oss-120b', name: 'OVH gpt-oss-120b' },
      { id: 'gpt-oss-20b', name: 'OVH gpt-oss-20b' },
      { id: 'Qwen2.5-VL-72B-Instruct', name: 'OVH Qwen2.5-VL-72B' },
      { id: 'qwen3-vl-30b-a3b', name: 'OVH Qwen3-VL 30B' },
      { id: 'Qwen3.8-27B', name: 'OVH Qwen3.8 27B' },
      { id: 'gemma-4-26b-a4b', name: 'OVH Gemma 4 26B' },
      { id: 'Qwen3.5-9B', name: 'OVH Qwen3.5 9B' },
    ],
    note: '匿名可用，33 个模型中 16 个可跑，约 400-600ms。',
  },
  // 仅作为「用户自备凭证」的模板存在：默认不启用、不自动拾取 key、不参与任何别名路由。
  // 想用必须自己在面板粘 key（消耗你自己的套餐额度，网关不替你决定）。
  'ark-plan': {
    label: '火山方舟 套餐端点（需你自备凭证，默认不启用）',
    kind: 'openai',
    baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    modelsURL: null,
    auth: 'bearer',
    free: true,
    modelsHint: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4.1-flash-economy', name: 'DeepSeek V4.1 Flash Economy' },
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'deepseek-latest', name: 'DeepSeek Latest' },
      { id: 'doubao-seed-evolving', name: '豆包 Seed Evolving' },
      { id: 'doubao-seed-2.1-pro', name: '豆包 Seed 2.1 Pro' },
      { id: 'doubao-seed-2.1-turbo', name: '豆包 Seed 2.1 Turbo' },
      { id: 'doubao-seed-2.1-lite', name: '豆包 Seed 2.1 Lite' },
      { id: 'doubao-seed-2.0-mini', name: '豆包 Seed 2.0 Mini' },
      { id: 'kimi-k3', name: 'Kimi K3' },
      { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code' },
      { id: 'kimi-k2.8-preview', name: 'Kimi K2.8 Preview' },
      { id: 'kimi-latest', name: 'Kimi Latest' },
      { id: 'glm-5.3', name: 'GLM 5.3' },
      { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
      { id: 'glm-latest', name: 'GLM Latest' },
      { id: 'ark-code-latest', name: 'Ark Code Latest' },
    ],
    note: '这是你自己的付费套餐，有额度限制。网关默认不启用、不会自动读取你的凭据；要接请手动粘 key，且建议只在你愿意消耗额度时打开。',
  },
}

/** 单一门面模型：客户端只看到一个名字，网关内部自动选路。 */
export const DEFAULT_FACADE = {
  enabled: true,
  modelId: 'QuChen-v1.1-pro',
  displayName: 'QuChen v1.1 Pro',
  description: '统一门面模型：按优先级自动选用当前可用的最强上游模型。',
  /**
   * 首选名单（正则，按优先级）。命中即排到候选链最前。
   * 用户要求「最好是 deepseek-v4.1-flash」，所以它排第一。
   */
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
  /** 明确降智的模型，只在全都不可用时才用。 */
  avoid: ['lfm-|1\\.7b|nano|\\bmini\\b|\\blite\\b|lightning|laguna-xs|0\\.6b|guard'],
}

/** 统一记忆默认值。 */
export const DEFAULT_MEMORY = {
  /** 会话粘性：同一段对话尽量绑同一个模型，换源才重绑。 */
  sticky: true,
  stickyTtlMs: 30 * 60 * 1000,
  maxSessions: 200,
  /** 历史归一化：剥掉上一个模型的私有字段，保证任意模型都读得懂。 */
  sanitize: true,
  /** 上下文守卫：历史超过模型窗口的多少比例时，试图换更大的模型。 */
  contextGuardRatio: 0.8,
  bindings: {},
}
export const DEFAULT_ALIASES = {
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

export function templateUpstream(id) {
  const t = TEMPLATES[id]
  if (!t) throw new Error(`未知上游模板: ${id}`)
  return {
    id,
    label: t.label,
    kind: t.kind ?? 'openai',
    template: id,
    baseURL: t.baseURL,
    modelsURL: t.modelsURL ?? null,
    auth: t.auth ?? 'bearer',
    headers: t.headers ?? {},
    free: !!t.free,
    enabled: true,
    keys: [],
    models: (t.modelsHint ?? []).map((m) => ({ ...m, contextWindow: m.contextWindow ?? 131072, maxTokens: m.maxTokens ?? 8192 })),
    discoveredAt: null,
    health: { failStreak: 0, lastOkAt: 0, lastFailAt: 0 },
    supportsTools: null,
  }
}

export function defaultConfig() {
  const cfg = {
    version: 2,
    host: '127.0.0.1',
    port: 8787,
    requireKey: true,
    clientKeys: [newClientKey()],
    routing: {
      maxAttempts: 8,
      cooldownSeconds: 90,
      queueMaxWaitMs: 75000,
      upstreamTimeoutMs: 180000,
      retryOn: [408, 409, 425, 429, 500, 502, 503, 504, 529],
    },
    upstreams: {
      kilo: { ...templateUpstream('kilo'), enabled: true },
      ovh: { ...templateUpstream('ovh'), enabled: true },
      pollinations: templateUpstream('pollinations'),
      ollama: { ...templateUpstream('ollama'), enabled: false },
      lmstudio: { ...templateUpstream('lmstudio'), enabled: false },
      openrouter: { ...templateUpstream('openrouter'), enabled: false },
      groq: { ...templateUpstream('groq'), enabled: false },
      gemini: { ...templateUpstream('gemini'), enabled: false },
      github: { ...templateUpstream('github'), enabled: false },
      nvidia: { ...templateUpstream('nvidia'), enabled: false },
      cerebras: { ...templateUpstream('cerebras'), enabled: false },
      mistral: { ...templateUpstream('mistral'), enabled: false },
      together: { ...templateUpstream('together'), enabled: false },
      deepseek: { ...templateUpstream('deepseek'), enabled: false },
      anthropic: { ...templateUpstream('anthropic'), enabled: false },
    },
    aliases: { ...DEFAULT_ALIASES },
    // 单一门面模型：客户端只看到一个名字，内部自动选路
    facade: { ...DEFAULT_FACADE },
    // 统一记忆：会话粘性 + 历史归一化
    memory: { ...DEFAULT_MEMORY },
    dsh: {
      providerId: 'quchenai',
      displayName: 'QuchenAI 免费网关',
      profile: 'desktop',
    },
    stats: { startedAt: null, requests: 0, failures: 0 },
  }
  return cfg
}

/** 读配置；缺失或损坏时落地默认配置。 */
export function loadConfig({ create = true } = {}) {
  ensureHome()
  const raw = readJson(paths.config, null)
  if (!raw) {
    if (!create) return defaultConfig()
    const cfg = defaultConfig()
    writeJsonAtomic(paths.config, cfg)
    log('已生成默认配置', paths.config)
    return cfg
  }
  const cfg = normalizeConfig(raw)
  return cfg
}

export function normalizeConfig(raw) {
  const base = defaultConfig()
  const cfg = { ...base, ...raw }
  cfg.port = Number(cfg.port) || 8787
  cfg.host = String(cfg.host || '127.0.0.1')
  cfg.clientKeys = Array.isArray(cfg.clientKeys) && cfg.clientKeys.length ? cfg.clientKeys.map(String) : base.clientKeys
  cfg.routing = { ...base.routing, ...(raw.routing ?? {}) }
  cfg.aliases = { ...base.aliases, ...(raw.aliases ?? {}) }
  cfg.facade = { ...base.facade, ...(raw.facade ?? {}) }
  cfg.memory = { ...base.memory, ...(raw.memory ?? {}) }
  cfg.dsh = { ...base.dsh, ...(raw.dsh ?? {}) }
  cfg.stats = { ...base.stats, ...(raw.stats ?? {}) }
  const ups = {}
  for (const [id, up] of Object.entries(raw.upstreams ?? {})) {
    const t = TEMPLATES[up.template ?? id] ?? TEMPLATES.custom
    ups[id] = {
      ...up,
      id,
      label: up.label ?? t.label,
      kind: up.kind ?? t.kind ?? 'openai',
      template: up.template ?? id,
      baseURL: up.baseURL ?? t.baseURL,
      modelsURL: up.modelsURL ?? t.modelsURL ?? null,
      auth: up.auth ?? t.auth ?? 'bearer',
      headers: up.headers ?? t.headers ?? {},
      free: up.free ?? !!t.free,
      enabled: up.enabled !== false,
      keys: Array.isArray(up.keys) ? up.keys : [],
      models: Array.isArray(up.models) ? up.models : [],
      discoveredAt: up.discoveredAt ?? null,
      health: up.health ?? { failStreak: 0, lastOkAt: 0, lastFailAt: 0 },
      supportsTools: up.supportsTools ?? null,
    }
  }
  cfg.upstreams = Object.keys(ups).length ? ups : base.upstreams
  return cfg
}

export function saveConfig(cfg) {
  writeJsonAtomic(paths.config, normalizeConfig(cfg))
}

/* ------------------------------------------------------------------ *
 * 密钥池
 * ------------------------------------------------------------------ */
export function keyValue(entry) {
  return typeof entry === 'string' ? entry : entry?.value
}

/** 冷却中的 key 跳过；返回可用的 key 条目（无 key 要求的上游返回占位）。 */
export function availableKeys(upstream, now = Date.now()) {
  if (!upstream.keys || upstream.keys.length === 0) {
    return upstream.auth === 'none' ? [null] : []
  }
  const ok = upstream.keys.filter((k) => !(typeof k === 'object' && k.cooldownUntil && k.cooldownUntil > now))
  const cool = upstream.keys.filter((k) => typeof k === 'object' && k.cooldownUntil && k.cooldownUntil > now)
  return [...ok, ...cool.sort((a, b) => (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0)).slice(0, 1)]
}

function keyIndexOf(up, keyEntry) {
  const value = keyValue(keyEntry)
  return up.keys.findIndex((k) => keyValue(k) === value)
}

export function markKeyFailure(cfg, upstreamId, keyEntry, { cooldownMs, reason }) {
  const up = cfg.upstreams[upstreamId]
  if (!up || keyEntry == null) return
  const idx = keyIndexOf(up, keyEntry)
  if (idx < 0) return
  const entry = typeof up.keys[idx] === 'string' ? { value: up.keys[idx] } : { ...up.keys[idx] }
  entry.failCount = (entry.failCount ?? 0) + 1
  entry.lastFailAt = Date.now()
  entry.lastFailReason = reason ?? 'unknown'
  if (cooldownMs > 0) entry.cooldownUntil = Date.now() + cooldownMs
  up.keys[idx] = entry
  saveConfig(cfg)
}

export function markKeyOk(cfg, upstreamId, keyEntry) {
  const up = cfg.upstreams[upstreamId]
  if (!up || keyEntry == null) return
  const idx = keyIndexOf(up, keyEntry)
  if (idx < 0) return
  const entry = typeof up.keys[idx] === 'string' ? { value: up.keys[idx] } : { ...up.keys[idx] }
  entry.failCount = 0
  entry.cooldownUntil = 0
  entry.lastOkAt = Date.now()
  up.keys[idx] = entry
  saveConfig(cfg)
}

/* ------------------------------------------------------------------ *
 * 用量记录
 * ------------------------------------------------------------------ */
export function recordUsage(entry) {
  try {
    ensureHome()
    appendFileSync(paths.usage, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
    if (statSync(paths.usage).size > 32 * 1024 * 1024) {
      const lines = readFileSync(paths.usage, 'utf8').trim().split('\n').slice(-2000)
      writeFileSync(paths.usage, lines.join('\n') + '\n', 'utf8')
    }
  } catch (error) { log('usage 写入失败', String(error?.message || error)) }
}

export function readUsage(limit = 200) {
  try {
    const lines = readFileSync(paths.usage, 'utf8').trim().split('\n').filter(Boolean)
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

export function usageSummary() {
  const rows = readUsage(5000)
  const byModel = new Map()
  let prompt = 0
  let completion = 0
  let total = 0
  for (const r of rows) {
    total++
    prompt += r.promptTokens ?? 0
    completion += r.completionTokens ?? 0
    const key = `${r.provider ?? '?'}/${r.model ?? '?'}`
    const cur = byModel.get(key) ?? { key, requests: 0, promptTokens: 0, completionTokens: 0 }
    cur.requests++
    cur.promptTokens += r.promptTokens ?? 0
    cur.completionTokens += r.completionTokens ?? 0
    byModel.set(key, cur)
  }
  return {
    requests: total,
    promptTokens: prompt,
    completionTokens: completion,
    models: [...byModel.values()].sort((a, b) => b.requests - a.requests).slice(0, 20),
    recent: rows.slice(-30).reverse(),
  }
}
