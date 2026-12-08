import assert from 'node:assert/strict'
import test from 'node:test'
import { GIT_RULE, assertButCommand, landCommand, landOnto, landReady } from '../src/host/git-workflow.js'
import { install } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'

test('land target follows the repo, and but cannot step around the merge', () => {
  assert.equal(landOnto({ path: '/Users/chief/ds-bot-dev/src' }), 'dev')
  assert.equal(landOnto({ remote: 'https://github.com/callingforhelp/DS-Bot.git' }), 'dev')
  assert.equal(landOnto({ path: '/Users/chief/flinter-cnc-tabletop' }), 'main')
  assert.equal(landCommand({ path: '/repo/ds-bot-dev/src' }, '<branch>'), 'land merge <branch> --onto dev --json')
  assert.equal(landCommand({ path: '/repo/other' }, '<branch>'), 'land merge <branch> --onto main --json')
  assert.equal(GIT_RULE.includes('land merge <branch> --onto dev --json'), true)
  assert.equal(GIT_RULE.includes('land merge <branch> --onto main --json'), true)
  assert.equal(GIT_RULE.includes('Runs, the swarm picker, or Chief'), true)
  assert.equal(landReady({ applied: 1, dirty: false }).ok, true)
  assert.equal(landReady({ applied: 2, dirty: false }).code, 'STACKED')
  assert.equal(landReady({ applied: 0, dirty: false }).code, 'NO_LANE')
  assert.equal(landReady({ applied: 1, dirty: true }).code, 'DIRTY')
  for (const command of ['push', 'pull', 'pr', 'pull-request', 'merge', 'undo']) {
    assert.equal(assertButCommand([command]).code, 'LAND_GATE')
  }
  assert.equal(assertButCommand(['oplog', 'restore']).code, 'LAND_GATE')
  assert.equal(assertButCommand(['oplog', 'list']).ok, true)
  assert.equal(assertButCommand(['status']).ok, true)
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
