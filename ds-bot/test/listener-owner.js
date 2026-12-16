import assert from 'node:assert/strict'

// Capture the registering module rather than relying on listener order or function text.
export function captureStreamListeners(ctx) {
  const registrations = []
  const on = ctx.on
  ctx.on = (event, listener, options) => {
    if (event === 'llm/stream') registrations.push({ listener, caller: new Error().stack.split('\n')[2] })
    return on.call(ctx, event, listener, options)
  }
  return module => {
    const url = new URL(`../src/host/${module}.js`, import.meta.url).href
    const matches = registrations.filter(entry => entry.caller.includes(`${url}:`))
    assert.equal(matches.length, 1, `expected one llm/stream listener from ${module}`)
    return matches[0].listener
  }
}
