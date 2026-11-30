#!/usr/bin/env node
/**
 * QuchenAI-API 命令行：serve / status / stop / models / test / apply / add-key / discover / guide
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureHome, loadConfig, saveConfig, paths, templateUpstream, TEMPLATES, keyValue, log,
} from '../src/core.mjs'
import { modelCatalog } from '../src/server.mjs'
import { applyToClients, clientGuide, renderGuide, patchDshProfile } from '../src/apply.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function out(value) { process.stdout.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value, null, 2) + '\n') }

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (item.startsWith('--')) {
      const eq = item.indexOf('=')
      if (eq > 0) flags[item.slice(2, eq)] = item.slice(eq + 1)
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[item.slice(2)] = argv[++i]
      else flags[item.slice(2)] = true
    } else positional.push(item)
  }
  return { positional, flags }
}

async function cmdServe(flags) {
  const cfg = loadConfig()
  if (flags.detach) {
    if (existsSync(paths.pid)) {
      const old = Number(readFileSync(paths.pid, 'utf8').trim())
      if (old && processAlive(old)) { out({ ok: true, already: true, pid: old, url: `http://${cfg.host}:${cfg.port}` }); return }
    }
    const child = spawn(process.execPath, [join(HERE, 'qai.mjs'), 'serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, QAI_DETACHED: '1' },
    })
    child.unref()
    writeFileSync(paths.pid, String(child.pid), 'utf8')
    out({ ok: true, detached: true, pid: child.pid, url: `http://${cfg.host}:${cfg.port}`, panel: `http://${cfg.host}:${cfg.port}/` })
    return
  }
  const { startQaiServer } = await import('../src/server.mjs')
  const { url } = await startQaiServer({ config: cfg })
  writeFileSync(paths.pid, String(process.pid), 'utf8')
  out(`QuchenAI-API 运行中：${url}\n管理面板：${url}/`)
  const shutdown = () => { try { rmSync(paths.pid, { force: true }) } catch { /* 忽略 */ } process.exit(0) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function cmdStatus() {
  const cfg = loadConfig()
  const url = `http://${cfg.host}:${cfg.port}`
  let health = null
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) })
    health = await res.json()
  } catch { health = null }
  let pid = null
  try { pid = Number(readFileSync(paths.pid, 'utf8').trim()) } catch { pid = null }
  out({
    running: !!health,
    url,
    panel: `${url}/`,
    pid: pid && processAlive(pid) ? pid : null,
    home: paths.home,
    requireKey: cfg.requireKey,
    clientKey: cfg.clientKeys[0],
    upstreams: Object.values(cfg.upstreams).map((up) => ({
      id: up.id, enabled: up.enabled !== false, free: !!up.free,
      keys: up.keys.length,
      readyKeys: up.keys.filter((k) => !(typeof k === 'object' && k.cooldownUntil > Date.now())).length,
      models: up.models.length,
    })),
    models: modelCatalog(cfg).map((m) => m.id),
  })
}

function cmdStop() {
  let pid = null
  try { pid = Number(readFileSync(paths.pid, 'utf8').trim()) } catch { pid = null }
  if (!pid || !processAlive(pid)) { out({ ok: true, already: 'stopped' }); return }
  try { process.kill(pid, 'SIGTERM') } catch { /* 忽略 */ }
  try { rmSync(paths.pid, { force: true }) } catch { /* 忽略 */ }
  out({ ok: true, stopped: pid })
}

function cmdModels() {
  const cfg = loadConfig()
  out(modelCatalog(cfg).map((m) => ({ id: m.id, ready: m.ready, context: m.context_window, alias: !!m.alias })))
}

async function cmdTest(flags) {
  const cfg = loadConfig()
  const url = `http://${cfg.host}:${cfg.port}/v1/chat/completions`
  const model = flags.model || 'auto'
  const started = Date.now()
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.clientKeys[0]}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: flags.prompt || '回复两个字：成功' }], max_tokens: 48 }),
      signal: AbortSignal.timeout(Number(flags.timeout || 90000)),
    })
    const text = await res.text()
    out({ ok: res.ok, status: res.status, ms: Date.now() - started, provider: res.headers.get('x-qai-provider'), body: text.slice(0, 800) })
  } catch (error) {
    out({ ok: false, ms: Date.now() - started, error: String(error?.message || error) })
  }
}

function cmdApply(flags) {
  const cfg = loadConfig()
  const targets = String(flags.targets ?? flags.target ?? 'dsh').split(',').map((t) => t.trim()).filter(Boolean)
  out(applyToClients(cfg, { targets }))
}

function cmdAddKey(flags, positional) {
  const cfg = loadConfig()
  const upstreamId = flags.upstream ?? positional[0]
  const value = flags.key ?? positional[1]
  if (!upstreamId || !value) throw new Error('用法: qai add-key <上游> <key>')
  const up = cfg.upstreams[upstreamId]
  if (!up) throw new Error(`没有上游 ${upstreamId}，可用: ${Object.keys(cfg.upstreams).join(', ')}`)
  const values = String(value).split(/[\s,]+/).filter(Boolean)
  const existing = new Set(up.keys.map((k) => keyValue(k)))
  for (const v of values) if (!existing.has(v)) up.keys.push({ value: v, addedAt: Date.now(), failCount: 0, cooldownUntil: 0 })
  up.enabled = true
  saveConfig(cfg)
  out({ ok: true, upstream: upstreamId, keys: up.keys.length })
}

function cmdEnable(flags, positional, enabled) {
  const cfg = loadConfig()
  let id = flags.id ?? positional[0]
  const template = flags.template
  if (!id && template) id = template
  if (!id) throw new Error('用法: qai enable <上游id> 或 --template <模板>')
  if (!cfg.upstreams[id]) {
    if (!TEMPLATES[template ?? id]) throw new Error(`未知上游/模板: ${id}`)
    cfg.upstreams[id] = templateUpstream(template ?? id)
  }
  cfg.upstreams[id].enabled = enabled
  saveConfig(cfg)
  out({ ok: true, upstream: id, enabled })
}

async function cmdDiscover(flags) {
  const cfg = loadConfig()
  const { discoverModels } = await import('../src/gateway.mjs')
  const ids = flags.id ? [flags.id] : Object.keys(cfg.upstreams).filter((id) => cfg.upstreams[id].enabled !== false)
  const result = {}
  for (const id of ids) {
    const up = cfg.upstreams[id]
    const models = await discoverModels(up)
    result[id] = models.length
    if (models.length) { up.models = models; up.discoveredAt = Date.now() }
  }
  saveConfig(cfg)
  out({ ok: true, discovered: result })
}

function cmdGuide() {
  const cfg = loadConfig()
  const file = join(paths.home, '接入指南.md')
  writeFileSync(file, renderGuide(cfg), 'utf8')
  out({ ok: true, file, ...clientGuide(cfg) })
}

function cmdPatch() {
  const cfg = loadConfig()
  out(patchDshProfile(cfg))
}

async function cmdInstall(flags) {
  const { installPlugin } = await import('../src/install.mjs')
  const result = installPlugin({ profile: flags.profile, source: flags.source })
  out(result)
}

async function cmdSelftest() {
  const cfg = loadConfig()
  const checks = []
  const { startQaiServer } = await import('../src/server.mjs')
  const { server, url } = await startQaiServer({ config: cfg, port: 0, host: '127.0.0.1' })
  try {
    const health = await (await fetch(`${url}/health`)).json()
    checks.push({ step: 'health', ok: health.ok === true })
    const models = await (await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${cfg.clientKeys[0]}` } })).json()
    checks.push({ step: 'models', ok: Array.isArray(models.data) && models.data.length > 0, count: models.data?.length ?? 0 })
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.clientKeys[0]}` },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'ping' }], max_tokens: 24 }),
      signal: AbortSignal.timeout(60000),
    })
    const body = await res.text()
    checks.push({ step: 'chat(auto)', ok: res.ok, status: res.status, provider: res.headers.get('x-qai-provider'), body: body.slice(0, 300) })
  } catch (error) {
    checks.push({ step: 'exception', ok: false, error: String(error?.message || error) })
  } finally {
    await new Promise((r) => server.close(r))
  }
  out({ ok: checks.every((c) => c.ok), checks })
}

const HELP = `QuchenAI-API v1.0.0

用法: qai <命令> [参数]

命令:
  serve [--detach]                 前台/后台启动网关（默认 http://127.0.0.1:8787）
  status                           查看运行状态、key 池、模型清单
  stop                             停止后台网关
  models                           列出可用模型（含别名）
  test --model <id>                用网关发一次真实请求（默认模型 auto）
  apply --targets dsh,env,guide    一键写入 DSH / 环境变量 / 接入指南
  install-plugin [--profile desktop]  把 dsh-quchenai 装进 DSH profile（junction + bundles）
  add-key <上游> <key...>          向某上游追加 key（可空格分隔多个）
  enable <上游> / disable <上游>     启用/停用上游
  discover [--id <上游>]            从上游拉取真实模型清单
  guide                            生成接入指南并打印各客户端片段
  patch                            仅改写 DSH cordis.patch.yml 的 provider 段
  selftest                         零外部依赖自检（临时端口跑全链路）

上游模板: ${Object.keys(TEMPLATES).join(', ')}
数据目录: ${paths.home}
`

const argv = process.argv.slice(2)
const command = argv[0]
const { positional, flags } = parseArgs(argv.slice(1))

try {
  ensureHome()
  switch (command) {
    case 'serve': await cmdServe(flags); break
    case 'status': await cmdStatus(); break
    case 'stop': cmdStop(); break
    case 'models': cmdModels(); break
    case 'test': await cmdTest(flags); break
    case 'apply': cmdApply(flags); break
    case 'add-key': cmdAddKey(flags, positional); break
    case 'enable': cmdEnable(flags, positional, true); break
    case 'disable': cmdEnable(flags, positional, false); break
    case 'discover': await cmdDiscover(flags); break
    case 'guide': cmdGuide(); break
    case 'patch': cmdPatch(); break
    case 'install-plugin': case 'install': await cmdInstall(flags); break
    case 'selftest': await cmdSelftest(); break
    case 'help': case '--help': case '-h': case undefined: out(HELP); break
    default: out(`未知命令: ${command}\n\n` + HELP); process.exit(1)
  }
} catch (error) {
  out({ ok: false, error: String(error?.message || error), stack: process.env.QAI_DEBUG ? String(error?.stack) : undefined })
  log('CLI 异常', String(error?.message || error))
  process.exit(1)
}
