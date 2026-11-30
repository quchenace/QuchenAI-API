/**
 * 本机凭据采集：扫描常见位置里的 LLM API key 模式，输出候选清单（默认脱敏）。
 *
 * ⚠ 明确排除用户自己的付费凭证：
 *   - 不扫描 ~/.dsh/.credentials.yaml（那里是用户自己花钱买的套餐凭证）
 *   - 任何 ark- 开头的 key 直接丢弃（火山方舟是用户付费订阅，不能拿去烧额度）
 *   目的是找「别的服务的免费额度」，不是动用户自己的资产。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, extname } from 'node:path'

const REVEAL = process.argv.includes('--reveal')
const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')

/** 用户自有付费凭证：绝不出现在结果里。 */
const USER_PAID = /^(ark-|sk-ant-|github_pat_|ghp_|gho_)/i

/** key 模式：各家前缀 + 通用 sk- 形态。 */
const PATTERNS = [
  { name: 'openai/sk', re: /sk-[A-Za-z0-9\-_]{20,}/g, providers: 'openai,openrouter,deepseek,siliconflow,glm,moonshot,minimax' },
  { name: 'anthropic', re: /sk-ant-[A-Za-z0-9\-_]{20,}/g, providers: 'anthropic' },
  { name: 'groq', re: /gsk_[A-Za-z0-9\-_]{20,}/g, providers: 'groq' },
  { name: 'google/aiza', re: /AIza[A-Za-z0-9\-_]{20,}/g, providers: 'gemini' },
  { name: 'huggingface', re: /hf_[A-Za-z0-9\-_]{20,}/g, providers: 'huggingface' },
  { name: 'replicate', re: /r8_[A-Za-z0-9\-_]{20,}/g, providers: 'replicate' },
  { name: 'nvidia', re: /nvapi-[A-Za-z0-9\-_]{20,}/g, providers: 'nvidia' },
  { name: 'github', re: /(?:github_pat_|ghp_|gho_)[A-Za-z0-9\-_]{20,}/g, providers: 'github' },
  { name: 'cerebras', re: /csk-[A-Za-z0-9\-_]{20,}/g, providers: 'cerebras' },
  { name: 'mistral', re: /[A-Za-z0-9]{8}xxxxxxxxxxxxxxxxx/g, providers: 'mistral' },
  { name: 'generic-bearer', re: /api[_-]?key\s*[=:]\s*["']?([A-Za-z0-9\-_\.]{24,})/gi, providers: 'unknown' },
  { name: 'base64-json', re: /"apiKey"\s*:\s*"([A-Za-z0-9\-_\.]{16,})"/gi, providers: 'unknown' },
]

const ROOTS = [
  join(homedir(), '.dsh'),
  join(homedir(), '.config'),
  join(homedir(), '.cursor'),
  join(homedir(), '.continue'),
  join(homedir(), '.cline'),
  join(homedir(), 'AppData', 'Roaming', 'Code'),
  join(homedir(), 'AppData', 'Roaming', 'Claude'),
  join(homedir(), 'AppData', 'Roaming', 'CherryStudio'),
  join(homedir(), 'AppData', 'Roaming', 'Chatbox'),
  join(homedir(), 'AppData', 'Local', 'Programs'),
  'D:\\QUCHENALL',
  'D:\\WeChatagent',
]

const SKIP_DIR = /(node_modules|\.git|\.pnpm|__pycache__|dist|build|\\.cache|logs|sessions|\\.venv|site-packages|quchenai)/i
/** 用户自有凭据文件：整份跳过，连读都不读。 */
const SKIP_FILES = new Set(['.credentials.yaml', '.credentials.yml', 'dsh-expression.json'])
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.7z', '.rar', '.mp4', '.mp3', '.pdf', '.exe', '.dll', '.so', '.node', '.bin', '.db', '.sqlite', '.lock', '.map'])
const TEXT_EXT = new Set(['.json', '.yaml', '.yml', '.env', '.txt', '.js', '.mjs', '.cjs', '.ts', '.md', '.toml', '.ini', '.cfg', '.conf', '.xml', '.properties', '.sql', '.log', ''])

const MAX_FILE = 4 * 1024 * 1024
const hits = new Map()
let scanned = 0

function mask(v) {
  if (REVEAL) return v
  if (v.length <= 12) return v.slice(0, 4) + '***'
  return v.slice(0, 8) + '***' + v.slice(-4)
}

function record(key, source, kind) {
  if (!key || key.length < 16) return
  if (/^(sk-xxx|sk-your|your-|placeholder|changeme|test-key)/i.test(key)) return
  // 用户自有付费凭证：无条件丢弃
  if (USER_PAID.test(key)) return
  if (hits.has(key)) { hits.get(key).sources.push(source); return }
  hits.set(key, { key, kind, sources: [source] })
}

function walk(dir, depth = 0) {
  if (depth > 7 || !existsSync(dir)) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIR.test(entry.name) || SKIP_DIR.test(full)) continue
      walk(full, depth + 1)
      continue
    }
    if (!entry.isFile()) continue
    if (SKIP_FILES.has(entry.name)) continue
    const ext = extname(entry.name).toLowerCase()
    if (SKIP_EXT.has(ext)) continue
    if (entry.name === 'package.json' || entry.name.endsWith('.md')) continue
    let size = 0
    try { size = statSync(full).size } catch { continue }
    if (size > MAX_FILE || size < 8) continue
    let text = ''
    try { text = readFileSync(full, 'utf8') } catch { continue }
    scanned++
    for (const pattern of PATTERNS) {
      const re = new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : pattern.re.flags + 'g')
      let m
      while ((m = re.exec(text)) !== null) {
        const value = m[1] && m[1].length >= 16 ? m[1] : m[0]
        if (/^\d{4}-\d{2}/.test(value)) continue
        record(value, full, pattern.name)
      }
    }
  }
}

console.log('扫描根目录:', ROOTS.length, '个')
for (const root of ROOTS) walk(root)

const sorted = [...hits.values()].sort((a, b) => b.sources.length - a.sources.length)
console.log(`\n扫描文件 ${scanned} 个，命中 ${sorted.length} 个疑似 key\n`)
for (const hit of sorted) {
  console.log(`${hit.kind.padEnd(16)} ${mask(hit.key).padEnd(26)} ${hit.sources[0]}`)
}
const out = sorted.map((h) => ({ kind: h.kind, key: REVEAL ? h.key : mask(h.key), sources: h.sources }))
const { writeFileSync } = await import('node:fs')
writeFileSync('D:/QUCHENALL/QuChenDev/QuchenAI-API/docs/harvest.json', JSON.stringify(out, null, 2))
console.log('\n明细: docs/harvest.json （默认脱敏，加 --reveal 输出明文）')
