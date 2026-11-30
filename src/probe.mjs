/**
 * 免费模型探测：遍历某上游的模型清单，逐个打最小推理，筛出「当前真的能跑」的模型。
 * 这是网关的核心能力之一（面板「探测免费模型」按钮 / CLI `qai probe`）。
 */
export async function probeUpstream(upstream, { limit = 40, concurrency = 6, timeoutMs = 12000, prompt = '只回复两个字：成功' } = {}) {
  const models = (upstream.models ?? []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean).slice(0, limit)
  const key = upstream.keys?.find((k) => !(typeof k === 'object' && k.cooldownUntil > Date.now())) ?? upstream.keys?.[0] ?? null
  const auth = {}
  const value = typeof key === 'string' ? key : key?.value
  if (value) {
    if (upstream.auth === 'x-api-key') auth['x-api-key'] = value
    else if (upstream.auth !== 'none') auth.authorization = `Bearer ${value}`
  }
  auth['content-type'] = 'application/json'
  const base = String(upstream.baseURL ?? '').replace(/\/+$/, '')
  const url = upstream.template === 'pollinations' || /\/openai$/.test(base) ? base : `${base}/chat/completions`

  const usable = []
  const rejected = []
  const queue = models.slice()
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (queue.length) {
      const model = queue.shift()
      const started = Date.now()
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 24 }),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const text = await res.text()
        const ms = Date.now() - started
        if (!res.ok) { rejected.push({ model, status: res.status, detail: text.slice(0, 120).replace(/\s+/g, ' '), ms }); continue }
        let json = null
        try { json = JSON.parse(text) } catch { /* 继续判非法 */ }
        if (!json) { rejected.push({ model, status: 200, detail: `非 JSON: ${text.slice(0, 80)}`, ms }); continue }
        const content = json?.choices?.[0]?.message?.content ?? ''
        const calls = json?.choices?.[0]?.message?.tool_calls?.length ?? 0
        usable.push({
          id: model,
          name: `${model}（${upstream.id}）`,
          ms,
          sample: String(content).replace(/\s+/g, ' ').slice(0, 60),
          supportsTools: calls > 0,
          contextWindow: 131072,
          maxTokens: 8192,
        })
      } catch (error) {
        rejected.push({ model, status: 0, detail: String(error?.message || error).slice(0, 100), ms: Date.now() - started })
      }
    }
  })
  await Promise.all(workers)
  return { upstream: upstream.id, tried: models.length, usable, rejected }
}
