import assert from 'node:assert/strict'
import test from 'node:test'
import { safeFailure, swarmRoutes } from '../src/host/swarm-routes.js'

const codex = { provider: 'sub2api-codex', model: 'sub2api/codex' }
const other = { provider: 'other', model: 'nested/model' }
function fixture() {
  let clock = 100
  const swarm = { id: 'a', ownerBotId: 'planner', coordinatorSessionId: 'coord' }
  const rt = {
    state: { swarms: { a: swarm }, sessionModelSelections: { coord: other } },
    cachedCatalog: () => [{ provider: codex.provider, id: codex.model }, other],
  }
  const routes = swarmRoutes(rt, () => clock, new Map())
  return { rt, swarm, ...routes, expire: () => { clock += 600_001 } }
}

test('Planner and legacy automatic Codex pins never substitute another paid route', () => {
  const { swarm, defaultInfo, observe, expire } = fixture()
  const worker = { role: 'worker', model: codex }
  assert.deepEqual(defaultInfo(swarm), { model: codex, availability: 'unknown', limited: false, requiresChoice: true })
  swarm.defaultWorkerModel = codex
  assert.equal(defaultInfo(swarm).requiresChoice, true)
  observe(swarm, worker)
  assert.equal(defaultInfo(swarm).availability, 'available')
  assert.equal(defaultInfo(swarm).requiresChoice, false)
  assert.equal(defaultInfo({ ...swarm, id: 'b', ownerBotId: 'another' }).availability, 'unknown')
  expire()
  assert.equal(defaultInfo(swarm).requiresChoice, true)
})

for (const [error, expected] of [[{ code: 'TRANSPORT', message: 'ECONNREFUSED' }, 'TRANSPORT'], [{ status: 401 }, 'AUTH'], [{ status: 403 }, 'AUTH'], [{ code: 'other' }, 'FAILED']]) {
  test(`safe worker failure: ${expected} ${error.status ?? ''}`, () => {
    const { swarm, defaultInfo, observe } = fixture()
    const worker = { role: 'worker', model: codex }
    const failure = safeFailure({ ...error, message: `${error.message} private-example.invalid/secret` }, 100)
    assert.equal(failure.code, expected)
    assert.doesNotMatch(JSON.stringify(failure), /private-example|secret/)
    observe(swarm, worker, failure)
    assert.equal(defaultInfo(swarm).availability, expected === 'FAILED' ? 'unknown' : 'unavailable')
    observe(swarm, worker)
    assert.equal(defaultInfo(swarm).availability, 'available')
  })
}

test('quota does not establish availability; missing credentials, hidden and absent routes fail closed', () => {
  const { swarm, rt, defaultInfo, validate, observe, expire } = fixture()
  observe(swarm, { role: 'worker', model: codex, quota: true }, safeFailure({ status: 429 }, 100))
  assert.equal(defaultInfo(swarm).limited, true)
  assert.equal(defaultInfo(swarm).availability, 'unknown')
  assert.throws(() => validate(swarm, codex))
  expire()
  assert.deepEqual(validate(swarm, codex), codex)
  rt.cachedCatalog = () => [{ ...codex, needsKey: true }, { ...other, hidden: true }]
  assert.equal(defaultInfo(swarm).availability, 'unavailable')
  for (const route of [codex, other, {}, null]) assert.throws(() => validate(swarm, route))
})

test('selection must confirm the exact route; selection is not proof of availability', async () => {
  const { rt, select, defaultInfo, swarm } = fixture()
  const worker = { sessionId: 'worker' }
  for (const selected of [undefined, other]) {
    rt.selectSessionModel = async () => ({ selected })
    await assert.rejects(select(worker, codex, () => true))
  }
  rt.selectSessionModel = async () => ({ selected: codex })
  await select(worker, codex, () => true)
  assert.equal(defaultInfo(swarm).availability, 'unknown')
})
