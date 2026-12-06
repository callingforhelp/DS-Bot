import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isClassifiedEndpoint, isTeamEndpoint, unclassifiedRemoteError } from '../src/shared/remote-endpoints.js'
import { remoteAccessError } from '../src/host/phone.js'

test('task result acknowledgement is team-scoped without widening the browser allowlist', () => {
  assert.equal(isClassifiedEndpoint('bot-task-opened'), true)
  assert.equal(isClassifiedEndpoint('bot-task-dismiss'), true)
  assert.equal(isTeamEndpoint('bot-task-opened'), true)
  assert.equal(isTeamEndpoint('bot-task-dismiss'), true)
  assert.equal(remoteAccessError({kind:'phone'}, 'bot-task-dismiss'), undefined)
  assert.equal(remoteAccessError({kind:'browser'}, 'bot-task-dismiss')?.code, 'bot/refused')
  assert.equal(remoteAccessError({kind:'phone'}, 'bot-task-opened'), undefined)
  assert.equal(remoteAccessError({kind:'browser'}, 'bot-task-opened')?.code, 'bot/refused')
  assert.equal(unclassifiedRemoteError('future-unlisted-endpoint')?.code, 'bot/refused')
  assert.equal(remoteAccessError(undefined, 'bot-task-opened')?.code, 'bot/refused')
})
