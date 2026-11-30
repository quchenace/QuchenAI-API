/**
 * 一键接入：把网关写入 DSH profile、环境变量与常见客户端配置。
 * 所有写入都先备份，返回可核对的变更清单。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { homeDir, log, paths } from './core.mjs'

function expand(p) { return p.replace(/^~(?=$|[\\/])/, homedir()) }

export function dshHome() {
  const env = process.env.DSH_HOME && process.env.DSH_HOME.trim()
  return resolve(expand(env || '~/.dsh'))
}

export function profileDir(profile = 'desktop') {
  return join(dshHome(), 'profiles', profile)
}

function backup(file) {
  if (!existsSync(file)) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(paths.backup, `${file.split(/[\\/]/).pop()}.${stamp}.bak`)
  try { copyFileSync(file, target); return target } catch { return null }
}

function upsertEnvFile(file, entries) {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : []
  const next = []
  const pending = new Map(Object.entries(entries))
  for (const line of lines) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    if (match && pending.has(match[1])) {
      next.push(`${match[1]}=${pending.get(match[1])}`)
      pending.delete(match[1])
    } else next.push(line)
  }
  while (next.length && next[next.length - 1] === '') next.pop()
  for (const [key, value] of pending) next.push(`${key}=${value}`)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, next.join('\n') + '\n', 'utf8')
  return file
}

/** 生成 pi-ai provider 段（YAML 文本，缩进由 baseIndent 决定）。 */
function providerYaml(cfg, baseIndent) {
  const providerId = cfg.dsh?.providerId ?? 'quchenai'
  const display = cfg.dsh?.displayName ?? 'QuchenAI 免费网关'
  const baseURL = `http://127.0.0.1:${cfg.port}/v1`
  const pad = ' '.repeat(baseIndent)
  const pad2 = ' '.repeat(baseIndent + 2)
  const pad3 = ' '.repeat(baseIndent + 4)

  // 门面模式：DSH 模型选择器里只留一个名字，内部路由完全隐藏
  if (cfg.facade?.enabled) {
    const enabledUps = Object.values(cfg.upstreams).filter((u) => u.enabled !== false)
    const ctx = enabledUps.reduce((n, u) => Math.max(n, Number(u.models?.[0]?.contextWindow ?? 131072)), 131072)
    return [
      `${pad}${providerId}:`,
      `${pad2}displayName: ${display}`,
      `${pad2}api: openai-completions`,
      `${pad2}baseURL: ${baseURL}`,
      `${pad2}apiKeyEnv: QUCHENAI_API_KEY`,
      `${pad2}models:`,
      `${pad3}- id: ${cfg.facade.modelId ?? 'QuChen-v1.1-pro'}`,
      `${pad3}  name: ${cfg.facade.displayName ?? 'QuChen v1.1 Pro'}`,
      `${pad3}  contextWindow: ${ctx}`,
      `${pad3}  maxTokens: 8192`,
    ]
  }

  const entries = []
  for (const [name, targets] of Object.entries(cfg.aliases ?? {})) {
    if (name === 'auto') continue
    entries.push({ id: name, name: `${name}（智能路由）`, ctx: 131072, max: 8192 })
  }
  const seen = new Set(entries.map((e) => e.id))
  let count = 0
  for (const [id, up] of Object.entries(cfg.upstreams)) {
    if (up.enabled === false) continue
    if (up.auth !== 'none' && up.keys.length === 0) continue
    for (const m of up.models ?? []) {
      const full = `${id}/${m.id}`
      if (seen.has(full)) continue
      seen.add(full)
      entries.push({ id: full, name: `${m.name ?? m.id}（${id}）`, ctx: m.contextWindow ?? 131072, max: m.maxTokens ?? 8192 })
      if (++count >= 60) break
    }
    if (count >= 60) break
  }

  const lines = [
    `${pad}${providerId}:`,
    `${pad2}displayName: ${display}`,
    `${pad2}api: openai-completions`,
    `${pad2}baseURL: ${baseURL}`,
    `${pad2}apiKeyEnv: QUCHENAI_API_KEY`,
  ]
  if (!entries.length) {
    lines.push(`${pad2}models: []`)
    return lines
  }
  lines.push(`${pad2}models:`)
  for (const entry of entries) {
    lines.push(`${pad3}- id: ${entry.id}`)
    lines.push(`${pad3}  name: ${entry.name}`)
    lines.push(`${pad3}  contextWindow: ${entry.ctx}`)
    lines.push(`${pad3}  maxTokens: ${entry.max}`)
  }
  return lines
}

/**
 * 在 cordis.patch.yml 里 upsert llm-pi-ai 的 provider 段。
 * 纯文本行插入：保留用户原有注释、顺序与其他 provider。
 */
/** 一行去掉缩进后的有效内容（空行/纯注释返回 ''）。 */
function indentOf(line) {
  const m = /^(\s*)/.exec(line)
  return line.trim() === '' || line.trimStart().startsWith('#') ? -1 : m[1].length
}

export function patchDshProfile(cfg) {
  const profile = cfg.dsh?.profile ?? 'desktop'
  const dir = profileDir(profile)
  const file = join(dir, 'cordis.patch.yml')
  const backupPath = backup(file)
  const providerId = cfg.dsh?.providerId ?? 'quchenai'
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '# QuchenAI 补丁层\n'
  const lines = text.split(/\r?\n/)
  const result = { file, backup: backupPath, changed: false, notes: [] }

  const idLineIdx = lines.findIndex((l) => /^-\s*id:\s*llm-pi-ai\s*$/.test(l))
  if (idLineIdx < 0) {
    // 没有 llm-pi-ai 条目：整段追加
    const block = [
      '',
      '# >>> QuchenAI-API（自动写入，一段可删）',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      ...providerYaml(cfg, 6),
      '# <<< QuchenAI-API',
    ]
    while (lines.length && lines[lines.length - 1] === '') lines.pop()
    lines.push(...block, '')
    writeFileSync(file, lines.join('\n'), 'utf8')
    result.changed = true
    result.notes.push('已追加 llm-pi-ai 条目')
    return result
  }

  // 顶层条目边界：只有「零缩进的 - 」或零缩进的正文才算下一个条目；
  // 模型列表项（缩进 10 的 "- id:"）属于本条目，绝不能当边界，否则会误判导致重复追加。
  let blockEnd = lines.length
  for (let i = idLineIdx + 1; i < lines.length; i++) {
    if (/^-\s/.test(lines[i]) || /^[^\s#]/.test(lines[i])) { blockEnd = i; break }
  }
  const block = lines.slice(idLineIdx, blockEnd)

  const providersIdx = block.findIndex((l) => /^ {4}providers:\s*$/.test(l))
  const fresh = providerYaml(cfg, 6)

  if (providersIdx < 0) {
    const configIdx = block.findIndex((l) => /^ {2}config:\s*$/.test(l))
    const insertAt = configIdx >= 0 ? configIdx + 1 : 2
    block.splice(insertAt, 0, '    providers:', ...fresh)
    result.notes.push(`已在 config 下新增 providers 与 ${providerId}`)
  } else {
    // 逐个缩进 6 的 provider 键定位；把同名的整段（含其缩进更深的子行）摘掉再插新段
    const start = providersIdx + 1
    const existingStart = block.findIndex((l, i) => i >= start && indentOf(l) === 6 && new RegExp(`^${providerId}:`).test(l.trim()))
    if (existingStart >= 0) {
      let existingEnd = block.length
      for (let i = existingStart + 1; i < block.length; i++) {
        const ind = indentOf(block[i])
        if (ind >= 0 && ind <= 6) { existingEnd = i; break }
      }
      block.splice(existingStart, existingEnd - existingStart, ...fresh)
      result.notes.push(`已替换已有的 ${providerId} provider 段`)
    } else {
      block.splice(start, 0, ...fresh)
      result.notes.push(`已在 providers 下新增 ${providerId}`)
    }
  }
  lines.splice(idLineIdx, blockEnd - idLineIdx, ...block)
  writeFileSync(file, lines.join('\n'), 'utf8')
  result.changed = true
  return result
}

/** DSH 配置 + 环境变量。 */
export function applyDsh(cfg) {
  const key = cfg.clientKeys[0]
  const envFile = join(dshHome(), '.env')
  const envWritten = upsertEnvFile(envFile, { QUCHENAI_API_KEY: key, QUCHENAI_BASE_URL: `http://127.0.0.1:${cfg.port}/v1` })
  const patch = patchDshProfile(cfg)
  return {
    target: 'dsh',
    envFile: envWritten,
    patchFile: patch.file,
    backup: patch.backup,
    notes: patch.notes,
    restartRequired: true,
    baseURL: `http://127.0.0.1:${cfg.port}/v1`,
    apiKey: key,
    providerId: cfg.dsh?.providerId ?? 'quchenai',
  }
}

/** 通用接入清单：给任意 OpenAI 兼容客户端 / SDK。 */
export function clientGuide(cfg) {
  const base = `http://127.0.0.1:${cfg.port}/v1`
  const key = cfg.clientKeys[0]
  const models = [
    'qai-auto',
    ...Object.keys(cfg.aliases ?? {}).filter((n) => n !== 'auto'),
    ...Object.entries(cfg.upstreams)
      .filter(([, up]) => up.enabled !== false && (up.auth === 'none' || up.keys.length))
      .flatMap(([id, up]) => up.models.slice(0, 3).map((m) => `${id}/${m.id}`)),
  ].slice(0, 24)
  return {
    baseURL: base,
    anthropicBaseURL: `http://127.0.0.1:${cfg.port}`,
    apiKey: key,
    models,
    snippets: {
      env: `OPENAI_BASE_URL=${base}\nOPENAI_API_KEY=${key}\nANTHROPIC_BASE_URL=http://127.0.0.1:${cfg.port}\nANTHROPIC_AUTH_TOKEN=${key}`,
      python: `from openai import OpenAI\nclient = OpenAI(base_url="${base}", api_key="${key}")\nresp = client.chat.completions.create(model="${models[0]}", messages=[{"role":"user","content":"你好"}])\nprint(resp.choices[0].message.content)`,
      node: `import OpenAI from 'openai'\nconst client = new OpenAI({ baseURL: '${base}', apiKey: '${key}' })\nconst resp = await client.chat.completions.create({ model: '${models[0]}', messages: [{ role: 'user', content: '你好' }] })\nconsole.log(resp.choices[0].message.content)`,
      curl: `curl ${base}/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${models[0]}","messages":[{"role":"user","content":"你好"}]}'`,
      claudeCode: `export ANTHROPIC_BASE_URL=http://127.0.0.1:${cfg.port}\nexport ANTHROPIC_AUTH_TOKEN=${key}`,
    },
  }
}

/**
 * 应用部署：targets 支持 dsh / env / guide。
 */
export function applyToClients(cfg, { targets = ['dsh'] } = {}) {
  const out = []
  for (const target of targets) {
    try {
      if (target === 'dsh') out.push({ ok: true, ...applyDsh(cfg) })
      else if (target === 'env') {
        const file = upsertEnvFile(join(homeDir(), 'qai.env'), {
          OPENAI_BASE_URL: `http://127.0.0.1:${cfg.port}/v1`,
          OPENAI_API_KEY: cfg.clientKeys[0],
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${cfg.port}`,
          ANTHROPIC_AUTH_TOKEN: cfg.clientKeys[0],
        })
        out.push({ ok: true, target, file })
      } else if (target === 'guide') {
        const file = join(homeDir(), '接入指南.md')
        writeFileSync(file, renderGuide(cfg), 'utf8')
        out.push({ ok: true, target, file })
      } else out.push({ ok: false, target, error: '未知目标' })
    } catch (error) {
      log('apply 失败', target, String(error?.message || error))
      out.push({ ok: false, target, error: String(error?.message || error) })
    }
  }
  return { ok: out.every((r) => r.ok), results: out }
}

export function renderGuide(cfg) {
  const g = clientGuide(cfg)
  return `# QuchenAI-API 接入指南

网关地址：\`${g.baseURL}\`
Anthropic 兼容：\`${g.anthropicBaseURL}\`
API Key：\`${g.apiKey}\`
可用模型：${g.models.map((m) => '`' + m + '`').join('、')}

## 1. DSH（DeepSeek Harness）
已写入 \`~/.dsh/profiles/${cfg.dsh?.profile ?? 'desktop'}/cordis.patch.yml\` 的 \`llm-pi-ai\` provider 段，
并写入 \`~/.dsh/.env\` 的 \`QUCHENAI_API_KEY\`。**重启 DSH 后**在模型选择器里选 QuchenAI 的模型即可。

## 2. 任意 OpenAI 兼容客户端（OpenAI SDK / Cline / Roo / Continue / ChatBox / Cherry Studio / LobeChat）
- Base URL：\`${g.baseURL}\`
- API Key：\`${g.apiKey}\`
- 模型：\`qai-auto\`（自动挑最健康的免费上游）或具体 \`上游/模型\`

\`\`\`bash
${g.snippets.env}
\`\`\`

\`\`\`bash
${g.snippets.curl}
\`\`\`

## 3. Anthropic 协议客户端（Claude Code 等）
\`\`\`bash
${g.snippets.claudeCode}
\`\`\`

## 4. Python / Node
\`\`\`python
${g.snippets.python}
\`\`\`

\`\`\`javascript
${g.snippets.node}
\`\`\`

## 5. 加免费额度
打开面板 \`http://127.0.0.1:${cfg.port}/\`，在「上游」里给对应来源粘 key（支持一行一个批量导入），
点「模型发现」自动抓取该来源的模型清单，点「测速」验证连通性。
网关会按健康度自动轮换 key、失败即换上游；429 的 key 自动冷却，冷却结束自动恢复。
`
}
