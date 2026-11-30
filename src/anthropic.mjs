/**
 * Anthropic Messages ⇄ OpenAI Chat Completions 双向转换。
 * 让 Claude Code / DSH anthropic 协议客户端也能吃本网关。
 */

/** 逐块解析 SSE，产出 {event, data}。 */
export async function* sseEvents(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      let event = 'message'
      const dataLines = []
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
      if (!dataLines.length) continue
      yield { event, data: dataLines.join('\n') }
    }
  }
  const tail = buffer.trim()
  if (tail.startsWith('data:')) yield { event: 'message', data: tail.slice(5).trimStart() }
}

function contentToOpenAI(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') parts.push({ type: 'text', text: block.text ?? '' })
    else if (block.type === 'image') {
      const src = block.source ?? {}
      const url = src.type === 'base64'
        ? `data:${src.media_type ?? 'image/png'};base64,${src.data}`
        : src.url
      if (url) parts.push({ type: 'image_url', image_url: { url } })
    }
  }
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text
  return parts
}

/** Anthropic 请求 → OpenAI 请求（messages/tools/参数）。 */
export function anthropicToOpenAI(body) {
  const messages = []
  if (typeof body.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system })
  } else if (Array.isArray(body.system)) {
    const text = body.system.map((b) => b?.text ?? '').join('\n').trim()
    if (text) messages.push({ role: 'system', content: text })
  }
  for (const msg of body.messages ?? []) {
    const role = msg.role === 'assistant' ? 'assistant' : 'user'
    const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }]
    const toolCalls = []
    const toolResults = []
    const normal = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        })
      } else if (block.type === 'tool_result') {
        const text = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content) ? block.content.map((c) => c?.text ?? '').join('\n') : ''
        toolResults.push({ role: 'tool', tool_call_id: block.tool_use_id, content: text })
      } else {
        normal.push(block)
      }
    }
    for (const tr of toolResults) messages.push(tr)
    if (normal.length || !toolCalls.length) {
      const content = contentToOpenAI(normal)
      messages.push({ role, content: content === '' ? '' : content })
    }
    if (toolCalls.length) {
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant' && last.content === '' && !last.tool_calls) {
        last.tool_calls = toolCalls
      } else {
        messages.push({ role: 'assistant', content: '', tool_calls: toolCalls })
      }
    }
  }
  const out = { model: body.model, messages, stream: !!body.stream }
  if (body.max_tokens != null) out.max_tokens = body.max_tokens
  if (body.temperature != null) out.temperature = body.temperature
  if (body.top_p != null) out.top_p = body.top_p
  if (body.stop_sequences?.length) out.stop = body.stop_sequences
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description ?? '', parameters: t.input_schema ?? { type: 'object', properties: {} } },
    }))
    if (body.tool_choice) {
      if (body.tool_choice.type === 'tool') out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } }
      else if (body.tool_choice.type === 'any') out.tool_choice = 'required'
      else if (body.tool_choice.type === 'auto') out.tool_choice = 'auto'
    }
  }
  return out
}

/** OpenAI 完成对象 → Anthropic message。 */
export function openAIToAnthropic(json, { model, requestId }) {
  const choice = json?.choices?.[0] ?? {}
  const raw = choice.message ?? {}
  const content = []
  if (typeof raw.content === 'string' && raw.content.length) content.push({ type: 'text', text: raw.content })
  else if (Array.isArray(raw.content)) {
    for (const part of raw.content) if (part?.type === 'text') content.push({ type: 'text', text: part.text })
  }
  if (Array.isArray(raw.tool_calls)) {
    for (const call of raw.tool_calls) {
      let input = {}
      try { input = JSON.parse(call?.function?.arguments ?? '{}') } catch { input = {} }
      content.push({ type: 'tool_use', id: call.id ?? 'toolu_' + Math.random().toString(36).slice(2), name: call.function?.name ?? 'tool', input })
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: '' })
  const stop = {
    stop: 'end_turn',
    length: 'max_tokens',
    tool_calls: 'tool_use',
    function_call: 'tool_use',
  }[choice.finish_reason] ?? 'end_turn'
  return {
    id: requestId ?? json?.id ?? 'msg_qai',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: json?.usage?.prompt_tokens ?? 0,
      output_tokens: json?.usage?.completion_tokens ?? 0,
    },
  }
}

/** 把 OpenAI SSE 事件流转成 Anthropic SSE 事件流（async generator of {event,data}）。 */
export async function* openAISSEToAnthropic(events, { model, requestId }) {
  const id = requestId ?? 'msg_qai_' + Math.random().toString(36).slice(2, 10)
  let started = false
  let textIndex = -1
  let toolIndex = -1
  let textOpen = false
  const toolBlocks = []
  let outputTokens = 0
  let stopReason = 'end_turn'

  const start = () => {
    started = true
    return {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
      },
    }
  }

  for await (const ev of events) {
    if (ev.data === '[DONE]') continue
    let json
    try { json = JSON.parse(ev.data) } catch { continue }
    if (!started) yield start()
    const choice = json.choices?.[0]
    if (json.usage?.completion_tokens != null) outputTokens = json.usage.completion_tokens
    if (!choice) continue
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string' && delta.content.length) {
      if (!textOpen) {
        textOpen = true
        textIndex = toolBlocks.length === 0 ? 0 : toolBlocks.length
        yield { event: 'content_block_start', data: { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } } }
      }
      yield { event: 'content_block_delta', data: { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: delta.content } } }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const pos = call.index ?? 0
        if (typeof call.function?.name === 'string' && call.function.name) {
          if (textOpen) { yield { event: 'content_block_stop', data: { type: 'content_block_stop', index: textIndex } }; textOpen = false }
          toolIndex = (textIndex >= 0 ? textIndex : 0) + toolBlocks.length + 1
          toolBlocks.push({ id: call.id ?? 'toolu_' + Math.random().toString(36).slice(2), name: call.function.name, index: toolIndex, pos })
          stopReason = 'tool_use'
          yield {
            event: 'content_block_start',
            data: { type: 'content_block_start', index: toolIndex, content_block: { type: 'tool_use', id: toolBlocks[toolBlocks.length - 1].id, name: call.function.name, input: {} } },
          }
        }
        const args = call.function?.arguments
        if (typeof args === 'string' && args.length) {
          const block = toolBlocks.find((b) => b.pos === pos) ?? toolBlocks[toolBlocks.length - 1]
          if (block) yield { event: 'content_block_delta', data: { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: args } } }
        }
      }
    }
    if (choice.finish_reason) {
      stopReason = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use' }[choice.finish_reason] ?? 'end_turn'
    }
  }

  if (!started) {
    yield start()
    yield { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
    yield { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } }
  }
  if (textOpen) yield { event: 'content_block_stop', data: { type: 'content_block_stop', index: textIndex } }
  for (const block of toolBlocks) yield { event: 'content_block_stop', data: { type: 'content_block_stop', index: block.index } }
  yield { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } } }
  yield { event: 'message_stop', data: { type: 'message_stop' } }
}
