/** 验证免费搜索的实际输出质量（多条不同查询）。 */
import { freeWebSearch } from '../src/search.mjs'

const QUERIES = [
  'BilldDesk remote desktop',
  'deepseek v4.1 flash 发布',
  'WebRTC H264 编码 硬件加速',
  'npm pnpm lockfile 冲突解决',
  'Electron 开机自启 实现',
]

for (const q of QUERIES) {
  const t0 = Date.now()
  try {
    const r = await freeWebSearch(q, { maxResults: 6 })
    console.log(`\n=== "${q}"  [${r.engine}]  ${Date.now() - t0}ms  共 ${r.sources.length} 条 ===`)
    for (const s of r.sources.slice(0, 4)) {
      console.log(`  · ${s.title.slice(0, 60)}`)
      console.log(`    ${s.url.slice(0, 90)}`)
      if (s.snippet) console.log(`    ${s.snippet.slice(0, 70)}`)
    }
  } catch (error) {
    console.log(`\n=== "${q}" 失败: ${String(error?.message || error).slice(0, 120)}`)
  }
}
