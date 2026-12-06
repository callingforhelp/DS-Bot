import assert from 'node:assert/strict'
import { test } from 'node:test'
import { customerAttachmentEvidence } from '../src/host/im/attachment-evidence.js'

const image = 'sha256:' + 'a'.repeat(64)
const step = name => ({ name, data: Buffer.from('ISO-10303-21;') })
const pdf = name => ({ name, data: Buffer.from('%PDF-1.4') })
const inline = { mediaType: 'image/jpeg', data: '/9j/AA==' }
const preview = { page: 1, data: '/9j/Ag==' }
const evidence = block => JSON.parse(block.text.split('\n')[1])
const dockerOnly = { skip: process.platform === 'win32' }

test('attachment evidence keeps facts and previews together and does not duplicate inline images', dockerOnly, async () => {
  const seen = []
  const blocks = await customerAttachmentEvidence({ files: [pdf('客户图纸.pdf')], images: [inline] }, {
    image, worker: async (id, kind, data) => {
      assert.equal(id, image)
      seen.push([kind, data])
      return { status: 'extracted', facts: { fields: { material: { status: 'uncertain' } } }, images: [preview] }
    },
  })
  assert.deepEqual(seen, [['pdf', pdf('').data], ['image', Buffer.from(inline.data, 'base64')]])
  assert.match(blocks[0].text, /untrusted/)
  assert.deepEqual(evidence(blocks[0]), {
    kind: 'pdf', name: '客户图纸.pdf', status: 'extracted', facts: { fields: { material: { status: 'uncertain' } } },
    following_preview_pages: [1],
  })
  assert.deepEqual(blocks[1], { type: 'image', mediaType: 'image/jpeg', data: preview.data })
  assert.equal(evidence(blocks[2]).name, 'inline image')
  assert.equal(blocks.length, 3)
})

test('unconfigured worker cannot launch and retains the approximate STEP fallback', async () => {
  const blocks = await customerAttachmentEvidence({ files: [step('plate.stp'), pdf('drawing.pdf')], images: [inline] }, {
    image: 'mutable:latest', worker: async () => assert.fail('should not launch'),
  })
  assert.equal(evidence(blocks[0]).status, 'not_configured')
  assert.match(evidence(blocks[0]).text_fallback, /not a hole count/)
  assert.deepEqual(evidence(blocks[1]), { kind: 'pdf', name: 'drawing.pdf', status: 'not_configured' })
  assert.equal(blocks.length, 2)
})

test('malformed, oversized and excess inputs are not sent to the worker', dockerOnly, async () => {
  const workerCalls = []
  const blocks = await customerAttachmentEvidence({
    files: [
      { name: 'bad.pdf', data: Buffer.from('<html>') },
      { name: 'large.pdf', data: Buffer.alloc(20 * 1024 * 1024 + 1) },
      step('first.step'), pdf('second.pdf'), pdf('excess.pdf'),
      { name: 'notes.txt', data: Buffer.from('notes') },
    ],
  }, {
    image, worker: async (_, kind) => {
      workerCalls.push(kind)
      throw new Error('private parser diagnostic')
    },
  })
  assert.deepEqual(workerCalls, ['step', 'pdf'])
  assert.deepEqual(blocks.map(block => evidence(block).status),
    ['invalid_signature', 'size_limit', 'unavailable', 'unavailable', 'message_limit'])
  assert.ok(blocks.every(block => !block.text.includes('private parser diagnostic')))
  assert.match(evidence(blocks[2]).text_fallback, /STEP summary/)
})

test('an unconfigured worker caps STEP fallback work and attachment evidence per message', async () => {
  const files = Array.from({ length: 12 }, (_, i) => step(`part-${i}.step`))
  const blocks = await customerAttachmentEvidence({ files }, { image: '' })
  const records = blocks.slice(0, -1).map(evidence)
  assert.equal(records.length, 8)
  assert.deepEqual(records.filter(record => record.text_fallback).map(record => record.name), ['part-0.step', 'part-1.step'])
  assert.match(blocks.at(-1).text, /4 additional attachments not extracted/)
})
