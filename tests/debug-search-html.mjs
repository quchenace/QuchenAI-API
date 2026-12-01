/** 调试 Bing / 其它搜索页的真实 HTML 结构，找出可解析的结果块。 */
const QUERY = 'BilldDesk remote desktop'

async function get(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(25000) })
  const text = await res.text()
  return { status: res.status, text }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const probes = [
  { id: 'bing', url: `https://www.bing.com/search?q=${encodeURIComponent(QUERY)}`, headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' } },
  { id: 'bing-en', url: `https://www.bing.com/search?q=${encodeURIComponent(QUERY)}&setlang=en`, headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } },
  { id: 'baidu', url: `https://www.baidu.com/s?wd=${encodeURIComponent(QUERY)}`, headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' } },
  { id: 'so360', url: `https://www.so.com/s?q=${encodeURIComponent(QUERY)}`, headers: { 'user-agent': UA } },
  { id: 'sogou', url: `https://www.sogou.com/web?query=${encodeURIComponent(QUERY)}`, headers: { 'user-agent': UA } },
]

for (const p of probes) {
  try {
    const { status, text } = await get(p.url, p.headers)
    const len = text.length
    // 尝试几种常见结果块特征
    const patterns = [
      ['h2>a', /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([^<]*)</g],
      ['b_algo', /class="b_algo"[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([^<]*)</g],
      ['mu', /<div class="result[\s\S]*?<a[^>]+href="([^"]+)"[\s\S]*?>([^<]*)</g],
      ['h3', /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([^<]*)</g],
      ['baidu-title', /<h3[^>]*class="[^"]*t[^"]*"[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([^<]*)</g],
      ['any-http-a', /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([^<]{6,})</g],
    ]
    let best = { name: '-', count: 0, first: '' }
    for (const [name, re] of patterns) {
      const m = [...text.matchAll(re)]
      if (m.length > best.count) best = { name, count: m.length, first: (m[0]?.[2] ?? '').replace(/\s+/g, ' ').trim() }
    }
    console.log(p.id.padEnd(10), 'status=' + status, 'len=' + len, '§', best.name, '×' + best.count, best.first.slice(0, 46))
    if (best.count === 0) console.log('    head:', text.slice(0, 160).replace(/\s+/g, ' '))
  } catch (error) {
    console.log(p.id.padEnd(10), 'ERR', String(error?.message || error).slice(0, 60))
  }
}
