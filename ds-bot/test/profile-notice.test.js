import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installProfileNotices } from '../src/host/profile-notice.js'

function runtime(state) {
  const calls = [], warnings = [], inboxes = new Map(), hooks = new Map()
  const rt = {
    state,
    ctx: { on: (name, handler) => hooks.set(name, handler) },
    readOnly() {},
    roomOf: id => state.rooms[id],
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid)?.id,
    groupOwners: new Map(['a', 'b'].map(id => [`group-${id}`, { botId: id, roomId: 'r' }])),
    live: new Map(['a', 'b'].map(id => [`group-${id}`, { taskContext: { task: `task-${id}`, hops: 0 } }])),
    async save({ required }) { assert.equal(required, true) },
    async ensureCapabilities() {},
    async resolveAgent(sid) {
      if (!inboxes.has(sid)) inboxes.set(sid, { nextStep: [], nextTurn: [] })
      const inbox = inboxes.get(sid)
      return { inbox, followup(message) { inbox.nextTurn.push(message); calls.push(sid) } }
    },
    warn: (...args) => warnings.push(args),
  }
  const notices = installProfileNotices(rt)
  const stage = id => {
    const sid = `group-${id}`
    return notices.stage(state.bots[id], id, sid, rt.live.get(sid).taskContext, 'private instructions')
  }
  const admit = async (id, messages) => (await hooks.get('agent/pre-step')({ agent: { id }, messages, step: 1 },
    async () => ({ kind: 'enter', messages }))).messages
  return { rt, calls, warnings, stage, admit }
}

const snapshot = state => JSON.parse(JSON.stringify(state))

test('profile notice can use the fifteenth reservation, recovers once, and cannot exceed the shared task budget', async () => {
  const state = {
    bots: Object.fromEntries(['a', 'b'].map(id => [id, { id, sessionId: `own-${id}`, instructions: 'private instructions' }])),
    rooms: { r: { members: ['a', 'b'], sessions: { a: 'group-a', b: 'group-b' } } },
    botRouting: { events: {}, tasks: { 'task-a': 14 }, findings: {} },
  }
  const initial = runtime(state)
  const notice = initial.stage('a')
  assert.equal(notice?.ordinal, 15)
  assert.equal(state.botRouting.tasks['task-a'], 15)
  const persisted = snapshot(state)
  const recovered = runtime(persisted)
  await recovered.rt.recoverProfileNotices()
  await recovered.rt.recoverProfileNotices()
  assert.deepEqual(recovered.calls, ['own-a'])
  const [message] = (await recovered.rt.resolveAgent('own-a')).inbox.nextTurn.splice(0)
  assert.deepEqual(await recovered.admit('own-a', [message, message]), [message])
  assert.deepEqual(await recovered.admit('own-a', [message]), [])
  assert.equal(recovered.stage('a'), undefined, 'a sixteenth notice is not staged')
  assert.equal(persisted.botRouting.tasks['task-a'], 15)
  assert.deepEqual(persisted.profileNotices, {})
  const again = runtime(snapshot(persisted))
  await again.rt.recoverProfileNotices()
  assert.deepEqual(again.calls, [])
})

for (const method of ['ensureCapabilities', 'resolveAgent']) {
  test(`profile notice restart isolates ${method} rejection, then sends the retained notice only once`, async () => {
    const state = {
      bots: Object.fromEntries(['a', 'b'].map(id => [id, { id, sessionId: `own-${id}`, instructions: 'private instructions' }])),
      rooms: { r: { members: ['a', 'b'], sessions: { a: 'group-a', b: 'group-b' } } },
    }
    const initial = runtime(state)
    assert.ok(initial.stage('a'))
    assert.ok(initial.stage('b'))
    const persisted = snapshot(state)
    const pendingBeforeRecovery = structuredClone(persisted.profileNotices)
    const { rt, calls, warnings, admit } = runtime(persisted)
    const original = rt[method]
    rt[method] = async sid => {
      if (sid === 'own-a') throw new Error(persisted.profileNotices.a.message.content[0].text)
      return original(sid)
    }

    await rt.recoverProfileNotices()
    assert.deepEqual(calls, ['own-b'])
    assert.deepEqual(persisted.profileNotices, pendingBeforeRecovery)
    assert.deepEqual(warnings, [['ds-bot: could not recover a pending profile notice']])

    // B is still queued; retrying after A recovers must not enqueue B again.
    rt[method] = original
    await rt.recoverProfileNotices()
    assert.deepEqual(calls, ['own-b', 'own-a'])
    for (const id of ['b', 'a']) {
      const sid = `own-${id}`
      const [message] = (await rt.resolveAgent(sid)).inbox.nextTurn.splice(0)
      assert.deepEqual(await admit(sid, [message, message]), [message])
      assert.deepEqual(await admit(sid, [message]), [])
    }
    const afterConsumption = runtime(snapshot(persisted))
    await afterConsumption.rt.recoverProfileNotices()
    assert.deepEqual(afterConsumption.calls, [])
    assert.deepEqual(persisted.profileNotices, {})
    assert.deepEqual(persisted.botRouting.tasks, { 'task-a': 1, 'task-b': 1 })
  })
}
