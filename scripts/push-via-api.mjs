/**
 * 当 github.com:443 不可达、但 api.github.com 可用时，用 Contents API 提交文件。
 * 用法: GH_TOKEN=xxx node scripts/push-via-api.mjs [--all]
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TOKEN = process.env.GH_TOKEN
if (!TOKEN) { console.error('缺少 GH_TOKEN'); process.exit(1) }
const OWNER = process.env.GH_OWNER || 'quchenace'
const REPO = process.env.GH_REPO || 'QuchenAI-API'
const BRANCH = process.env.GH_BRANCH || 'main'
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const API = `https://api.github.com/repos/${OWNER}/${REPO}/contents`
const HEAD = {
  authorization: `Bearer ${TOKEN}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'qai-push',
  'content-type': 'application/json',
}

/** 需要提交的文件（相对仓库根）。加 --all 则整站同步。 */
const FILES = [
  '.gitignore',
  'README.md',
  'package.json',
  'bin/qai.mjs',
  'src/core.mjs',
  'src/gateway.mjs',
  'src/server.mjs',
  'src/apply.mjs',
  'src/install.mjs',
  'src/probe.mjs',
  'src/anthropic.mjs',
  'src/reviver.mjs',
  'src/memory.mjs',
  'src/search.mjs',
  'tests/probe-search-backends.mjs',
  'tests/test-search.mjs',
  'tests/debug-search-html.mjs',
  'web/index.html',
  'scripts/bootstrap-upstreams.mjs',
  'scripts/tune-aliases.mjs',
  'scripts/tune-aliases-stable.mjs',
  'scripts/build-pool.mjs',
  'scripts/tune-aliases-quality.mjs',
  'scripts/purge-paid-keys.mjs',
  'scripts/push-via-api.mjs',
  'scripts/setup-facade.mjs',
  'scripts/expand-ovh.mjs',
  'tests/acceptance.mjs',
  'tests/dsh-config.test.mjs',
  'tests/failover.test.mjs',
  'tests/harvest-keys.mjs',
  'tests/harvest-public-keys.mjs',
  'tests/hunt.mjs',
  'tests/live-facade.test.mjs',
  'tests/memory-isolation.test.mjs',
  'tests/precise-probe.mjs',
  'tests/probe-free.mjs',
  'tests/protocol.test.mjs',
  'tests/quota-failover.test.mjs',
  'tests/scan-anon.mjs',
  'tests/scan-catalog.mjs',
  'tests/scan-upstreams.mjs',
]

const MSG = process.env.GH_MSG || 'feat: 模型级额度自动切换 + 后台额度再生守护'

async function currentSha(path) {
  const res = await fetch(`${API}/${path}?ref=${BRANCH}`, { headers: HEAD })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`)
  return (await res.json()).sha
}

async function putFile(path) {
  const full = join(ROOT, path)
  if (!existsSync(full)) { console.log('SKIP', path, '(本地不存在)'); return true }
  const content = readFileSync(full).toString('base64')
  const sha = await currentSha(path)
  const res = await fetch(`${API}/${path}`, {
    method: 'PUT', headers: HEAD,
    body: JSON.stringify({ message: MSG, content, branch: BRANCH, ...sha ? { sha } : {} }),
  })
  if (!res.ok) { console.log('FAIL', path, res.status, (await res.text()).slice(0, 140)); return false }
  console.log('OK  ', path, sha ? '(更新)' : '(新建)')
  return true
}

let ok = 0, fail = 0
for (const path of FILES) (await putFile(path)) ? ok++ : fail++
console.log(`\n完成：${ok} 成功，${fail} 失败`)
console.log(`仓库: https://github.com/${OWNER}/${REPO}`)
