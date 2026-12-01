/** 探测免费搜索后端：匿名 HTML/JSON 接口，看谁能真的返回结果。 */
const QUERY = 'BilldDesk remote desktop'

const BACKENDS = [
  {
    id: 'ddg-html',
    name: 'DuckDuckGo HTML',
    run: async () => {
      const res = await fetch('https://html.duckduckgo.com/html/', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
        body: new URLSearchParams({ q: QUERY }).toString(),
        signal: AbortSignal.timeout(20000),
      })
      const html = await res.text()
      const links = [...html.matchAll(/<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([^<]*)</g)]
      return { status: res.status, count: links.length, first: links[0]?.[2]?.trim() }
    },
  },
  {
    id: 'ddg-lite',
    name: 'DuckDuckGo Lite',
    run: async () => {
      const res = await fetch('https://lite.duckduckgo.com/lite/', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        body: new URLSearchParams({ q: QUERY }).toString(),
        signal: AbortSignal.timeout(20000),
      })
      const html = await res.text()
      const links = [...html.matchAll(/<a[^>]+class="result-link"[^>]*href="([^"]+)"[^>]*>([^<]*)</g)]
      return { status: res.status, count: links.length, first: links[0]?.[2]?.trim() }
    },
  },
  {
    id: 'bing',
    name: 'Bing',
    run: async () => {
      const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(QUERY)}&setlang=zh-CN`, {
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'accept-language': 'zh-CN,zh;q=0.9' },
        signal: AbortSignal.timeout(20000),
      })
      const html = await res.text()
      const links = [...html.matchAll(/<h2><a href="(http[^"]+)"[^>]*>([^<]*)</g)]
      return { status: res.status, count: links.length, first: links[0]?.[2]?.trim() }
    },
  },
  {
    id: 'searx-json',
    name: 'SearXNG JSON',
    run: async () => {
      const instances = ['https://searx.be', 'https://search.bus-hit.me', 'https://priv.au', 'https://searxng.site', 'https://opnxng.com']
      for (const base of instances) {
        try {
          const res = await fetch(`${base}/search?q=${encodeURIComponent(QUERY)}&format=json`, { headers: { accept: 'application/json', 'user-agent': 'qai' }, signal: AbortSignal.timeout(12000) })
          if (!res.ok) continue
          const ct = res.headers.get('content-type') ?? ''
          if (!ct.includes('json')) continue
          const json = await res.json()
          const n = (json.results ?? []).length
          if (n > 0) return { status: res.status, count: n, first: json.results[0]?.title, note: base }
        } catch { /* 下一个 */ }
      }
      return { status: 0, count: 0, note: '所有实例都失败' }
    },
  },
  {
    id: 'mojeek',
    name: 'Mojeek',
    run: async () => {
      const res = await fetch(`https://www.mojeek.com/search?q=${encodeURIComponent(QUERY)}`, {
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
        signal: AbortSignal.timeout(20000),
      })
      const html = await res.text()
      const links = [...html.matchAll(/<a class="title" href="([^"]+)"[^>]*>([^<]*)</g)]
      return { status: res.status, count: links.length, first: links[0]?.[2]?.trim() }
    },
  },
  {
    id: 'wikipedia',
    name: 'Wikipedia API',
    run: async () => {
      const res = await fetch(`https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(QUERY)}&format=json&srlimit=5`, { signal: AbortSignal.timeout(15000) })
      const json = await res.json()
      const n = (json.query?.search ?? []).length
      return { status: res.status, count: n, first: json.query?.search?.[0]?.title }
    },
  },
]

for (const b of BACKENDS) {
  try {
    const r = await b.run()
    console.log((r.count > 0 ? '✅' : '❌'), b.id.padEnd(12), 'status=' + String(r.status).padEnd(4), 'results=' + String(r.count).padEnd(3), (r.first ?? r.note ?? '').slice(0, 40))
  } catch (error) {
    console.log('❌', b.id.padEnd(12), 'ERR', String(error?.message || error).slice(0, 60))
  }
}
