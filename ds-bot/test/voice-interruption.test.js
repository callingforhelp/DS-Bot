import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyVoiceInterruption } from '../src/host/voice-interruption.js'

const decision = (text, running = true) => classifyVoiceInterruption({ text, running }).decision

test('high-confidence spoken interruption phrases steer only while the Bot is running', () => {
  for (const text of [
    'wait, use the other file',
    'Wait a second — that is the wrong folder',
    'hold on, do not edit that yet',
    'hang on, check the tests first',
    'stop that',
    'no wait, use the staging deploy',
    'scratch that, keep the existing parser',
    'cancel that and use the smaller fixture',
    'quick correction, the port is 3097',
    "that's wrong, use the second account",
    'actually no, use the smaller model',
    'instead use the cached result',
  ]) {
    assert.equal(decision(text, true), 'steer', text)
    assert.equal(decision(text, false), 'queue', `${text} must not steer an idle Bot`)
  }
})

test('standalone interruption commands accept transcript punctuation', () => {
  for (const text of ['Wait.', 'Stop!', 'Stop that.', 'Interrupt!', 'Scratch that…']) {
    assert.equal(decision(text), 'steer', text)
    assert.equal(decision(text, false), 'queue', text)
  }
})

test('ordinary tasks and dangerous keyword lookalikes queue', () => {
  for (const text of [
    'stop the server and restart it',
    'stop the deployment job',
    'hold on to the current artifact',
    'actually implement the search feature',
    'use the existing parser',
    "that's a good approach",
    'change the endpoint timeout to thirty seconds',
    'cancel the scheduled job',
    'check git status',
    'please refactor the voice panel',
  ]) {
    const result = classifyVoiceInterruption({ text, running: true })
    assert.equal(result.decision, 'queue', text)
    assert.notEqual(result.intent, 'interruption', text)
  }
})

test('explicit deferrals stay queued even when they contain correction words', () => {
  for (const text of [
    "when you're done, use the other file",
    'after this, stop the server',
    'once you finish, change that setting',
    'later, use the other account',
    'next, check the deployment',
  ]) {
    assert.equal(decision(text, true), 'queue', text)
  }
})

test('Chinese conversational interruption phrases are conservative but supported', () => {
  for (const text of [
    '等等，用另一个文件',
    '等一下，不要改那个',
    '先别删除',
    '停一下，用另一个配置',
    '不对，用第二个账号',
  ]) {
    assert.equal(decision(text, true), 'steer', text)
    assert.equal(decision(text, false), 'queue', `${text} must not steer an idle Bot`)
  }
  for (const text of [
    '停止服务器并重启',
    '使用现有解析器',
    '完成后用另一个文件',
  ]) {
    assert.equal(decision(text, true), 'queue', text)
  }
})

test('empty and uncertain transcripts queue with low-confidence evidence', () => {
  assert.equal(decision('', true), 'queue')
  const ordinary = classifyVoiceInterruption({ text: 'maybe we could look at the parser', running: true })
  assert.equal(ordinary.decision, 'queue')
  assert.equal(ordinary.confidence, 'low')
  assert.equal(ordinary.intent, 'ordinary')

  const uncertain = classifyVoiceInterruption({ text: 'wait what did you mean', running: true })
  assert.equal(uncertain.decision, 'uncertain')
  assert.equal(uncertain.sendMode, 'queue', 'an uncertain interruption never cuts into running work')
  assert.equal(uncertain.confidence, 'low')

  for (const text of [
    'use the existing parser instead of writing a new one',
    'change that timeout to thirty seconds',
    'stop using the deprecated API in the new implementation',
    'stop editing generated files and update the template',
    '改成更小的模型，然后实现搜索功能',
    '换成另一个文件并更新测试',
  ]) {
    const result = classifyVoiceInterruption({ text, running: true })
    assert.equal(result.decision, 'uncertain', text)
    assert.equal(result.sendMode, 'queue', text)
  }
})
