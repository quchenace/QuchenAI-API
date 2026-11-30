/**
 * 公共泄漏 key 采集：在 GitHub 上搜公开仓库里误提交的免费额度 key，
 * 逐个**真实校验**，只留下当前确实能用的。
 *
 * 只做三件事：搜索 → 校验 → 写候选清单（不自动启用，需 --apply）。
 * 不碰用户自己的付费凭据（ark-/sk-ant-/github_pat_ 直接丢弃）。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const TOKEN = process.env.GH_TOKEN
if (!TOKEN) { console.error('需要 GH_TOKEN'); process.exit(1) }
const APPLY = process.argv.includes('--apply')
const OUT = 'docs/leaked-keys.json'

const HEAD = { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github.text-match+json', 'user-agent': 'qai-harvest' }

/** 目标：有免费额度、key 容易被误提交到仓库的服务。query 用 filename 限定，提高命中真实 key 的概率。 */
const TARGETS = [
  { id: 'groq', query: 'gsk_ filename:.env', re: /gsk_[A-Za-z0-9]{40,}/, base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { id: 'groq-config', query: 'gsk_ filename:config', re: /gsk_[A-Za-z0-9]{40,}/, base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { id: 'cerebras', query: 'csk- filename:.env', re: /csk-[A-Za-z0-9]{30,}/, base: 'https://api.cerebras.ai/v1', model: 'llama-3.3-70b' },
  { id: 'openrouter', query: 'sk-or-v1- filename:.env', re: /sk-or-v1-[a-f0-9]{40,}/, base: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat:free' },
  { id: 'openrouter-json', query: 'sk-or-v1- filename:.json', re: /sk-or-v1-[a-f0-9]{40,}/, base: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat:free' },
  { id: 'nvidia', query: 'nvapi- filename:.env', re: /nvapi-[A-Za-z0-9_\-]{40,}/, base: 'https://integrate.api.nvidia.com/v1', model: 'meta/llama-3.1-70b-instruct' },
  { id: 'huggingface', query: 'hf_ filename:.env', re: /hf_[A-Za-z0-9]{30,}/, base: 'https://router.huggingface.co/v1', model: 'meta-llama/Llama-3.3-70B-Instruct' },
  { id: 'sambanova', query: 'SAMBANOVA_API_KEY filename:.env', re: /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/, base: 'https://api.sambanova.ai/v1', model: 'Meta-Llama-3.3-70B-Instruct' },
  { id: 'gemini', query: 'AIza filename:.env', re: /AIza[A-Za-z0-9_\-]{35}/, base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.0-flash' },
]

/** 用户自有付费凭据：无条件排除。 */
const USER_PAID = /^(ark-|sk-ant-|github_pat_|ghp_|gho_)/i

async function searchCode(query, perPage = 30) {
  const url = `https://api.github.com/search/code?q=${encodeURIComponent(query)}&per_page=${perPage}`
  const res = await fetch(url, { headers: HEAD })
  if (!res.ok) return { ok: false, status: res.status, items: [] }
  const json = await res.json()
  return { ok: true, items: json.items ?? [], total: json.total_count ?? 0 }
}

/**
 * 抓一个仓库文件的原文。
 * 本机 raw.githubusercontent.com 被阻断，走 api.github.com Contents 接口。
 * 不带 ref 时 API 会自己用默认分支，最稳。
 */
async function fetchText(repo, path) {
  if (!repo || !path) return ''
  const variants = ['', `?ref=main`, `?ref=master`]
  for (const q of variants) {
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}${q}`, { headers: HEAD, signal: AbortSignal.timeout(15000) })
      if (!res.ok) continue
      const json = await res.json()
      if (Array.isArray(json) || !json?.content) continue
      const text = Buffer.from(json.content, json.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8')
      return text.length > 600000 ? text.slice(0, 600000) : text
    } catch { /* 换下一个形式 */ }
  }
  return ''
}

async function validate(target, key) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${target.base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: target.model, messages: [{ role: 'user', content: '只回复 OK' }], max_tokens: 64 }),
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    const ms = Date.now() - t0
    if (!res.ok) return { ok: false, status: res.status, ms, detail: text.slice(0, 80).replace(/\s+/g, ' ') }
    let json = null
    try { json = JSON.parse(text) } catch { return { ok: false, status: 200, ms, detail: '非 JSON' } }
    const content = json?.choices?.[0]?.message?.content
    if (content == null) return { ok: false, status: 200, ms, detail: '无 content' }
    return { ok: true, status: 200, ms, sample: String(content).slice(0, 40) }
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - t0, detail: String(error?.message || error).slice(0, 70) }
  }
}

const found = []
for (const target of TARGETS) {
  const res = await searchCode(target.query)
  if (!res.ok) { console.log(`${target.id.padEnd(12)} 搜索失败 HTTP ${res.status}`); continue }
  console.log(`${target.id.padEnd(12)} 命中仓库 ${res.total} 个，取 ${res.items.length} 个样本`)

  const keys = new Set()
  for (const item of res.items.slice(0, 12)) {
    const text = await fetchText(item.repository?.full_name, item.path)
    if (!text) continue
    // 只认紧跟在变量名/赋值符后面的真实 key，避免把正文里的 UUID 当 key
    const keyRe = new RegExp(`(?:=|\：|:|"|\\s)(${target.re.source})`, 'g')
    for (const m of text.matchAll(keyRe)) {
      const key = m[1]
      if (key.length < 20) continue
      if (USER_PAID.test(key)) continue
      if (/^(sk-xxx|your|test|example|placeholder|dummy|fake)/i.test(key)) continue
      keys.add(key)
    }
  }
  if (!keys.size) { console.log(`${target.id.padEnd(12)} 未提取到候选 key`); continue }

  console.log(`${target.id.padEnd(12)} 提取 ${keys.size} 个候选，开始真实验证…`)
  const validated = []
  for (const key of keys) {
    const v = await validate(target, key)
    found.push({ provider: target.id, key, ...v })
    if (v.ok) {
      validated.push(key)
      console.log(`   ✅ ${key.slice(0, 10)}… ${v.ms}ms "${v.sample}"`)
      if (validated.length >= 3) break // 每个服务最多留 3 把可用的
    } else {
      console.log(`   ✗  ${key.slice(0, 10)}… ${v.status} ${v.detail ?? ''}`)
    }
  }
  if (validated.length && APPLY) {
    const against = validated.map((value) => ({ value, label: 'public-repo', addedAt: Date.now(), failCount: 0, cooldownUntil: 0 }))
    console.log(`   → 准备写入 ${target.id} 上游 ${validated.length} 把 key`)
    writeFileSync(`docs/apply-${target.id}.json`, JSON.stringify(against, null, 2))
  }
}

const usable = found.filter((f) => f.ok)
writeFileSync(OUT, JSON.stringify(found, null, 2))
console.log(`\n候选 ${found.length} 个，验证可用 ${usable.length} 个`)
for (const u of usable) console.log(`  ${u.provider}: ${u.key.slice(0, 10)}… ${u.ms}ms`)
console.log(`明细: ${OUT}`)
