import { createInterface } from 'node:readline'
import { isAbsolute } from 'node:path'
import { openWatch, tools } from './watch.mjs'

const directory = process.env.HARDWARE_WATCH_DIR
if (!directory || !isAbsolute(directory)) throw new Error('Set HARDWARE_WATCH_DIR to a dedicated absolute directory')
process.umask(0o077)
const watch = openWatch(directory)
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = response => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...response })}\n`)
try {
  for await (const line of input) {
    let request
    try { request = JSON.parse(line) } catch {
      send({ id: null, error: { code: -32700, message: 'Invalid JSON' } })
      continue
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      send({ id: null, error: { code: -32600, message: 'Invalid request' } })
      continue
    }
    const { id, method, params } = request
    if (id === undefined) continue
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
      send({ id: null, error: { code: -32600, message: 'Invalid request id' } })
      continue
    }
    if (method === 'initialize') send({ id, result: {
      protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'hardware-watch', version: '1.0.0' },
    } })
    else if (method === 'ping') send({ id, result: {} })
    else if (method === 'tools/list') send({ id, result: { tools } })
    else if (method === 'tools/call' && tools.some(tool => tool.name === params?.name)) {
      try {
        const data = await watch.call(params.name, params.arguments)
        send({ id, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } })
      } catch {
        send({ id, result: { isError: true, content: [{ type: 'text', text: 'Check the tool arguments and local watch directory.' }] } })
      }
    } else send({ id, error: { code: method === 'tools/call' ? -32602 : -32601, message: 'Unknown tool or method' } })
  }
} finally { watch.close() }
