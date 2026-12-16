import assert from 'node:assert/strict'
import test from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { EventQueue } from '../src/host/local-agents/jsonrpc.js'

const route = { provider: 'local-codex-cli', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
for (const scenario of ['confirmed', 'unconfirmed', 'parent thread', 'cancelled', 'wrong effort']) {
  test(`Swarm adapter prompt boundary: ${scenario}`, async t => {
    let active = true
    const opens = [], prompts = []
    const swarm = {
      isWorker: id => id === 'worker',
      nativeWorker: () => active ? { from: 'parent' } : undefined,
      checkStep: async step => step.reasoningEffort === 'persistent',
    }
    const queue = new EventQueue()
    const engine = {
      async open(id, args) {
        opens.push({ id, args })
        if (scenario === 'cancelled') active = false
        return {
          threadId: scenario === 'parent thread' ? 'old' : 'new',
          persistentConfirmed: scenario !== 'unconfirmed',
          next: () => queue.next(),
        }
      },
      async prompt(session, blocks, options) {
        prompts.push({ session, options })
        throw new Error('Synthetic end of prompt')
      },
      async closeSession() {}, async close() {}, forget() {},
    }
    const adapter = new LocalAgentAdapter({
      rt: { swarm, warn() {} }, record: id => id === 'parent' ? { cliSessionId: 'old' } : undefined,
      saveRecord() {}, presetFor: () => 'workspace-write', cwdFor: async () => process.cwd(),
      spawnEngine: () => engine, toolsFor: () => [], idleCloseMs: 0,
    })
    t.after(async () => {
      await adapter.dispose()
      // Release the event pump only after the adapter has stopped consuming.
      queue.push({ type: 'done' })
    })
    adapter.ensureMcp = async () => ({})
    const request = { ...route, sessionId: 'worker', messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Synthetic brief' }] }], signal: AbortSignal.timeout(2000) }
    if (scenario === 'wrong effort') request.reasoningEffort = 'disabled'
    const expected = scenario === 'confirmed' ? /Synthetic end of prompt/
      : scenario === 'wrong effort' ? /Swarm worker route unavailable/
      : /Codex did not confirm an independent Persistent worker/
    await assert.rejects(Array.fromAsync(adapter.stream(request)), expected)
    assert.equal(opens.length, scenario === 'wrong effort' ? 0 : 1)
    if (opens.length) {
      assert.equal(opens[0].args.persistentWorker, true)
      assert.equal(opens[0].args.parentId, 'old')
      assert.equal(opens[0].args.model, route.model)
      assert.equal(opens[0].args.mode, 'workspace-write')
    }
    assert.equal(prompts.length, scenario === 'confirmed' ? 1 : 0)
    if (prompts.length) assert.equal(prompts[0].options.effort, 'persistent')
  })
}
