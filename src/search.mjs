/**
 * 免费网页搜索：匿名抓 Bing / 百度结果页并归一化为 { title, url, snippet }。
 * 不需要任何 API key，也不需要 DeepSeek 余额。
 *
 * 设计的取舍：
 *   - Bing 优先（结果更干净、真实 URL 好取），百度兜底（中文命中更好）
 *   - 只要拿到至少 1 条结果就算成功，不做多引擎合并排序（那容易引入噪声）
 *   - 归一化后的 URL 去掉 bing 的跳转壳，尽量给出可直接 cite 的地址
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** HTML 实体反转义（只需要常见的几个）。 */
function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
}

/** 去标签 + 压空白。 */
function stripTags(html) {
  return decodeEntities(String(html ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** Bing 的跳转壳 https://www.bing.com/ck/a?...&u=a1<base64url> → 真实 URL。 */
function unwrapBingUrl(url) {
  try {
    const u = new URL(url)
    if (!/bing\.com$/i.test(u.hostname) || !u.pathname.startsWith('/ck/')) return url
    const raw = u.searchParams.get('u')
    if (!raw) return url
    const b64 = raw.replace(/^a1/, '')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const decoded = Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    return /^https?:\/\//i.test(decoded) ? decoded : url
  } catch { return url }
}

/** Bing：按 b_algo 结果块解析，拿到 title / url / snippet 三件套。 */
function parseBing(html) {
  const out = []
  const blocks = html.split(/<li class="b_algo"/).slice(1)
  for (const block of blocks) {
    const titleMatch = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    if (!titleMatch) continue
    const url = unwrapBingUrl(decodeEntities(titleMatch[1]))
    const title = stripTags(titleMatch[2])
    const snippetMatch = /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(block)
      ?? /<p[^>]*>([\s\S]{20,}?)<\/p>/.exec(block)
      ?? /<span[^>]*class="[^"]*b_algoSlug[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(block)
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : ''
    if (!/^https?:\/\//i.test(url)) continue
    out.push({ url, title: title || url, snippet: snippet.slice(0, 300) })
  }
  return out
}

/** 百度：h3 标题块 + 摘要块。 */
function parseBaidu(html) {
  const out = []
  const blocks = html.split(/<div[^>]+class="[^"]*result[^"]*"/).slice(1)
  for (const block of blocks) {
    const titleMatch = /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    if (!titleMatch) continue
    const url = decodeEntities(titleMatch[1])
    const title = stripTags(titleMatch[2])
    const snippetMatch = /<span[^>]+class="[^"]*content-right[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(block)
      ?? /<div[^>]+class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : ''
    if (!/^https?:\/\//i.test(url)) continue
    out.push({ url, title: title || url, snippet: snippet.slice(0, 300) })
  }
  return out
}

/** 通用兜底：抓页面里所有带标题的外链（结构变化时仍能出东西）。 */
function parseGeneric(html, limit) {
  const out = []
  const seen = new Set()
  const re = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([^<]{8,})</g
  for (const m of html.matchAll(re)) {
    const url = decodeEntities(m[1])
    const title = stripTags(m[2])
    if (!title || /bing\.com|baidu\.com|microsoft|360|sogou/i.test(url)) continue
    if (seen.has(url)) continue
    seen.add(url)
    out.push({ url, title, snippet: '' })
    if (out.length >= limit) break
  }
  return out
}

async function fetchPage(url, { timeoutMs = 20000, method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      'user-agent': UA,
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      accept: 'text/html,application/xhtml+xml',
      ...method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
    },
    ...body ? { body } : {},
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  })
  const text = await res.text()
  return { status: res.status, text }
}

/**
 * 执行一次免费网页搜索。
 * @param {string} query 查询词
 * @param {{ maxResults?: number, signal?: AbortSignal }} opts
 * @returns {Promise<{ engine: string, sources: Array<{url,title,snippet}> }>}
 */
export async function freeWebSearch(query, { maxResults = 8, signal } = {}) {
  const q = String(query ?? '').trim()
  if (!q) throw new Error('query 不能为空')
  const limit = Math.max(1, Math.min(Number(maxResults) || 8, 20))
  const attempts = []

  // 1) Bing
  try {
    if (signal?.aborted) throw new Error('aborted')
    const { status, text } = await fetchPage(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=zh-CN`)
    let sources = parseBing(text)
    if (!sources.length) sources = parseGeneric(text, limit)
    if (sources.length) return { engine: 'bing', sources: sources.slice(0, limit) }
    attempts.push(`bing ${status} 无结果`)
  } catch (error) { attempts.push(`bing 失败 ${String(error?.message || error).slice(0, 40)}`) }

  // 2) 百度
  try {
    if (signal?.aborted) throw new Error('aborted')
    const { status, text } = await fetchPage(`https://www.baidu.com/s?wd=${encodeURIComponent(q)}&rn=${limit}`)
    let sources = parseBaidu(text)
    if (!sources.length) sources = parseGeneric(text, limit)
    if (sources.length) return { engine: 'baidu', sources: sources.slice(0, limit) }
    attempts.push(`baidu ${status} 无结果`)
  } catch (error) { attempts.push(`baidu 失败 ${String(error?.message || error).slice(0, 40)}`) }

  throw new Error(`所有免费搜索引擎都没有返回结果（${attempts.join('；')}）`)
}

/** 只检查配置层面的可用性，不发网络请求。 */
export function freeSearchAvailable() {
  return true
}
