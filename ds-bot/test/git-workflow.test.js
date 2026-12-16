import assert from 'node:assert/strict'
import test from 'node:test'
import { GIT_RULE } from '../src/host/git-workflow.js'
import { install } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'

test('the default Git rule preserves user control across repositories', () => {
  assert.match(GIT_RULE, /explicit user approval before pushing/)
  assert.match(GIT_RULE, /Never bypass required checks/)
})

test('every Bot prompt carries the git rule once', (t) => {
  const ctx = fakeContext()
  const bots = new Map([
    ['main', { name: 'Chief' }],
    ['worker', { name: 'Dev' }],
  ])
  install({
    ctx,
    selfOf: id => id,
    botOf: id => bots.get(id),
    roomOf: () => undefined,
    isMain: id => id === 'main',
  })
  t.after(() => ctx.dispose())
  const rules = id => ctx.sections.get('bot-team-rules').text({ agent: { id } })
  for (const id of ['main', 'worker']) {
    const hits = rules(id).split(GIT_RULE).length - 1
    assert.equal(hits, 1)
  }
  assert.equal(ctx.sections.get('bot-identity').text({ agent: { id: 'worker' } }).includes(GIT_RULE), false)
})
