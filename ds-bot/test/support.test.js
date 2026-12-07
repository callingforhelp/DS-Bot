import { createSupportChannels } from '../src/host/support-channels.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stringify } from 'yaml'
import { createRuntime } from '../index.js'
import { createSupportKnowledge, parseSupportItem } from '../src/host/support-knowledge.js'
import { createSupport, supportRisk, SUPPORT_HOLDING, SUPPORT_KEYWORDS } from '../src/host/support.js'
import { mockSupportLookup } from '../src/host/support-lookup.js'
import { triageBank } from '../src/host/triage.js'
import { fakeContext } from './fake-ctx.js'

const actor = { staff: true, actor: 'test-staff' }
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-support-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  cpSync(new URL('./fixtures/support-tenant', import.meta.url), join(workspace, 'support'), { recursive: true })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const knowledge = createSupportKnowledge({ home, workspace: () => workspace, now: () => Date.parse('2026-01-01') })
  return { home, workspace, knowledge }
}
function runtime(t, options = {}) {
  const f = fixture(t)
  const delivered = []
  const rt = {
    home: f.home, config: { workspace: f.workspace }, readOnly: () => undefined,
    state: { questions: {}, bots: {} }, selfOf: () => 'main', chatOf: () => 'staff-main',
    isCustomerPart: id => id.startsWith('customer'), customerIdentityOf: id => id.startsWith('customer') ? { connId: 'wecom', chatKey: id === 'customer-A-next' ? 'customer-A' : id } : undefined,
    save: async () => {}, warn() {}, sendSupportReply: async (entry, text) => { delivered.push({ customer: entry.customer_source.chatKey, text }) },
  }
  const bank = triageBank(f.home, () => {}, rt)
  const support = createSupport(rt, bank, options)
  rt.support = support
  const begin = (id, text) => support.begin(id, text, { ...rt.customerIdentityOf(id), binding: 'bot:main' }, 'main')
  const finish = async (id, text) => { support.capture(id, text); await support.finish(id) }
  return { ...f, rt, bank, support, begin, finish, delivered }
}

test('knowledge indexes only valid, published, effective sources with Git and version provenance', t => {
  const f = fixture(t)
  const source = readFileSync(join(f.workspace, 'support', 'policies', 'example.md'), 'utf8')
  const item = parseSupportItem(source)
  for (const [id, patch] of [['draft', { status: 'draft' }], ['review', { status: 'review' }], ['retired', { status: 'retired' }], ['future', { effective_from: '2030-01-01' }], ['expired', { effective_to: '2025-01-01' }]]) {
    const { text, ...front } = { ...item, id, ...patch }
    writeFileSync(join(f.workspace, 'support', 'policies', `${id}.md`), `---\n${stringify(front)}---\n${text}`)
  }
  writeFileSync(join(f.workspace, 'support', 'policies', 'bad.md'), '---\nid: [\n---\nbad')
  const root = f.knowledge.root()
  execFileSync('git', ['init', '-q', root])
  execFileSync('git', ['-C', root, 'add', '--', 'policies'])
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture knowledge'])
  const index = f.knowledge.reindex()
  assert.deepEqual(index.items.map(value => value.id), ['example-refund'])
  assert.match(index.sha, /^[a-f0-9]{40}$/)
  assert.equal(index.errors.length, 1)
  const found = f.knowledge.search('refund 退款')
  assert.equal(found.length, 1)
  assert.equal(found[0].version, '1')
  assert.equal(found[0].sha, index.sha)
  assert.deepEqual(f.knowledge.search('zzzzzzzzzzzz'), [])
  assert.ok(readFileSync(join(f.home, 'support', 'index.json'), 'utf8').includes(index.sha))
})

test('individual policy, FAQ and routing-rule edits preserve history, publish and rollback', t => {
  const f = fixture(t)
  for (const kind of ['policy', 'faq', 'rule']) {
    const save = (action, body = {}) => f.knowledge.save(kind, 'new-item', action, body, 'staff')
    const first = save('create', { text: '# Sample\noriginal searchabletoken' })
    assert.equal(first.item.status, 'draft')
    assert.equal(first.item.version, '1')
    assert.equal(f.knowledge.reindex().items.some(item => item.kind === kind && item.id === 'new-item'), false)
    assert.throws(() => save('publish'), /transition/)
    save('submit')
    const published = save('publish')
    assert.equal(published.item.version, '3')
    assert.equal(f.knowledge.reindex().items.find(item => item.kind === kind && item.id === 'new-item').status, 'published')
    save('update', { text: 'changed text' })
    assert.equal(f.knowledge.reindex().items.find(item => item.kind === kind && item.id === 'new-item').version, published.item.version)
    save('submit'); save('publish'); save('retire')
    const restored = save('rollback', { version: '3' })
    assert.equal(restored.item.status, 'published')
    assert.match(restored.item.text, /original searchabletoken/)
    assert.equal(restored.history.length, 8)
    assert.equal(restored.item.version, '8')
    assert.throws(() => save('update', { text: '' }), /text is required/)
    assert.throws(() => save('rollback', { version: 'missing' }), /not found/)
    assert.throws(() => save('update', { expected_version: 'old', text: 'x' }), /version changed/)
  }
  assert.throws(() => f.knowledge.get('policy', '../escape'), /Invalid/)
  assert.throws(() => parseSupportItem('no front matter'), /front matter/)
})

test('creating an item cannot overwrite a source with a different front-matter ID', t => {
  const f = fixture(t)
  const path = join(f.workspace, 'support', 'policies', 'example.md')
  const source = readFileSync(path, 'utf8')
  assert.throws(() => f.knowledge.save('policy', 'example', 'create', { text: 'Different policy' }, 'staff'),
    error => error.status === 409 && /source path/.test(error.message))
  assert.equal(readFileSync(path, 'utf8'), source)
  assert.equal(f.knowledge.get('policy', 'example-refund').item.status, 'published')
})

test('reindexing a checked-out draft cannot activate a publication from its future', t => {
  const f = fixture(t)
  const path = join(f.workspace, 'support', 'policies', 'example.md')
  const save = (action, body) => f.knowledge.save('policy', 'example-refund', action, body, 'staff')
  save('update', { text: 'New policy' })
  const draft = readFileSync(path, 'utf8')
  save('submit')
  const published = save('publish')
  assert.equal(f.knowledge.reindex().items[0].version, published.item.version)
  writeFileSync(path, draft)
  assert.equal(f.knowledge.reindex().items[0].version, '1')
  writeFileSync(path, draft.replace('New policy', 'Unrelated draft with the same version'))
  assert.equal(f.knowledge.reindex().items.length, 0)
})

test('risk triggers cover both languages, configurable keywords, amounts, unset limits and conflicts', () => {
  for (const [trigger, words] of Object.entries(SUPPORT_KEYWORDS)) {
    for (const word of [words[0], words.at(-1)]) assert.ok(supportRisk(word, []).includes(trigger), word)
  }
  assert.ok(supportRisk('custom-risk', [], { risk_keywords: { anger_abuse: ['custom-risk'] } }).includes('anger_abuse'))
  const policy = { kind: 'policy', limits: { refund: { max_auto_cny: 20 }, compensation: { max_auto_cny: 10 } }, escalate_when: ['urgent-review'] }
  assert.deepEqual(supportRisk('hello', [policy]), [])
  assert.ok(supportRisk('urgent-review', [policy]).includes('urgent-review'))
  for (const [kind, request] of [['refund', '退款￥21'], ['compensation', 'compensation 11 CNY']]) assert.ok(supportRisk(request, [policy]).includes(`${kind}_over_limit`))
  assert.ok(supportRisk('concession 11 CNY', [{ ...policy, limits: { concession: { max_auto_cny: 10 } } }]).includes('compensation_over_limit'))
  for (const [kind, request] of [['refund', 'refund 1 CNY'], ['compensation', '补偿1元']]) assert.ok(supportRisk(request, []).includes(`${kind}_limit_unset`))
  assert.equal(supportRisk('退款20元', [policy]).includes('refund_over_limit'), false)
  assert.equal(supportRisk('退款￥１．５元。', [policy]).includes('refund_over_limit'), false)
  assert.equal(supportRisk('退款10元，十分感谢', [policy]).includes('refund_over_limit'), false)
  assert.ok(supportRisk('补偿人民币1百元五角', [{ kind: 'policy', limits: { compensation: { max_auto_cny: 100 } } }]).includes('compensation_over_limit'))
  assert.ok(supportRisk('补偿100元5毛', [{ kind: 'policy', limits: { compensation: { max_auto_cny: 100 } } }]).includes('compensation_over_limit'))
  assert.equal(supportRisk('退款100元，一分钟前下单', [{ kind: 'policy', limits: { refund: { max_auto_cny: 100 } } }]).includes('refund_over_limit'), false)
  assert.equal(supportRisk('退款20元，二十分钟内到账', [{ kind: 'policy', limits: { refund: { max_auto_cny: 100 } } }]).includes('refund_over_limit'), false)
  assert.ok(supportRisk('先退款20元，再退两百', [{ kind: 'policy', limits: { refund: { max_auto_cny: 100 } } }]).includes('refund_over_limit'))
  for (const request of ['退款人民币1百', '退款￥1百', '退款1百元', '退款￥1万元', '退款1万元', '退款￥1.5 万元', '退款￥1e4元', '退款￥1,50', '退款1元和一万元']) {
    assert.ok(supportRisk(request, [policy]).includes('refund_over_limit'), request)
  }
  assert.ok(supportRisk('退款1元', [policy, { ...policy, limits: { refund: { max_auto_cny: 10 } } }]).includes('policy_conflict'))
})

test('retrieval records only this customer turn citations; customer tool output is compact', async t => {
  const s = runtime(t, { lookup: mockSupportLookup([]) })
  await s.begin('customer-A', 'hello')
  const snippets = await s.support.search('customer-A', 'refund 退款')
  assert.deepEqual(Object.keys(snippets[0]).sort(), ['id', 'text', 'title', 'version'])
  await s.finish('customer-A', 'cited answer [example-refund@1]')
  await s.begin('customer-B', 'hello')
  await s.finish('customer-B', 'hello B')
  const cases = await s.bank.supportCases()
  assert.deepEqual(cases[0].provenance, [{ id: 'example-refund', version: '1', sha: null }])
  assert.deepEqual(cases[0].support.citations, cases[0].provenance)
  assert.equal(cases[0].support.draft, 'cited answer')
  assert.ok(s.delivered.every(entry => !entry.text.includes('[example-refund@1]')))
  assert.deepEqual(cases[1].provenance, [])
  assert.ok(s.delivered.some(entry => entry.customer === 'customer-B' && entry.text === 'hello B'))
})

test('successful policy search does not clear missing or incorrect citations', async t => {
  const s = runtime(t)
  for (const [id, answer] of [['customer-A', 'Eligible.'], ['customer-B', 'Eligible. [example-refund@99]']]) {
    await s.begin(id, 'hello')
    await s.support.search(id, 'refund 退款')
    await s.finish(id, answer)
  }
  const cases = await s.bank.supportCases()
  assert.ok(cases.every(entry => entry.support.status === 'pending' && entry.support.triggers.includes('missing_policy_citation')))
  assert.ok(s.delivered.every(entry => entry.text === SUPPORT_HOLDING))
})

for (const action of ['approve', 'edit', 'reject', 'replace']) test(`${action} holds the draft, prevents customer approval and sends only staff-authorized text to A`, async t => {
  const s = runtime(t)
  await s.begin('customer-A', '律师：请处理')
  await s.finish('customer-A-next', 'PRIVATE_DRAFT')
  assert.deepEqual(s.delivered, [{ customer: 'customer-A', text: SUPPORT_HOLDING }])
  assert.match(s.rt.state.questions['staff-main'].detail, /legal_regulatory/)
  assert.match(s.rt.state.questions['staff-main'].detail, /PRIVATE_DRAFT/)
  const entry = (await s.support.admin('escalations', {}, actor)).items[0]
  const args = { id: entry.id, action, body: { expected_version: entry.support.draft_version, text: 'STAFF_TEXT' } }
  await assert.rejects(s.support.admin('decide', args, { ...actor, sessionId: 'customer-A' }), /Staff access/)
  await assert.rejects(s.support.admin('decide', { ...args, body: { expected_version: 0 } }, actor), /Draft changed/)
  const decided = await s.support.admin('decide', args, actor)
  assert.equal(decided.support.decision, action)
  assert.equal(decided.support.decisions.length, 1)
  assert.equal(s.delivered.length, action === 'reject' ? 1 : 2)
  if (action !== 'reject') assert.deepEqual(s.delivered.at(-1), { customer: 'customer-A', text: action === 'approve' ? 'PRIVATE_DRAFT' : 'STAFF_TEXT' })
  else assert.equal((await s.support.admin('escalations', {}, actor)).items.length, 1)
})

test('delivery failure marks drafts undeliverable and retains exact approval; risky cards cannot leak', async t => {
  const s = runtime(t)
  await s.begin('customer-A', 'unsafe')
  assert.equal(await s.support.holdCard('customer-A', 'q:1', 'PRIVATE QUESTION'), true)
  const entry = (await s.support.admin('escalations', {}, actor)).items[0]
  assert.equal(await s.support.holdCard('customer-A', 'q:1', 'PRIVATE QUESTION'), true)
  assert.equal((await s.support.admin('escalations', {}, actor)).items[0].support.draft_version, entry.support.draft_version)
  s.rt.sendSupportReply = async () => { throw new Error('WeCom Customer Service reply window or quota exhausted (5 replies within 48 hours)') }
  const result = await s.support.admin('decide', { id: entry.id, action: 'approve', body: { expected_version: entry.support.draft_version } }, actor)
  assert.equal(result.support.status, 'undeliverable')
  assert.match(result.support.delivery_error, /window or quota/)
  assert.equal(s.rt.state.questions['staff-main'], undefined)
  assert.equal((await s.support.admin('escalations', {}, actor)).items[0].support.status, 'undeliverable')
  assert.deepEqual(s.delivered.map(entry => entry.text), [SUPPORT_HOLDING])
})

test('review cards refresh the draft and advance after rejection while retaining the case', async t => {
  const s = runtime(t)
  await s.begin('customer-A', 'unsafe')
  await s.support.holdCard('customer-A', 'q:1', 'PRIVATE QUESTION')
  const old = s.rt.state.questions['staff-main']
  await s.finish('customer-A', 'Updated draft')
  const updated = s.rt.state.questions['staff-main']
  assert.notEqual(updated.id, old.id)
  assert.match(updated.detail, /Updated draft/)
  await s.begin('customer-B', 'unsafe')
  await s.finish('customer-B', 'Next draft')
  await s.support.answer('staff-main', { selected: ['Reject'] })
  assert.match(s.rt.state.questions['staff-main'].detail, /Next draft/)
  assert.equal((await s.support.admin('escalations', {}, actor)).items[0].support.status, 'rejected')
})

test('holding a customer question after buffered prose keeps the choices on finish', async t => {
  const s = runtime(t)
  const sent = []
  s.rt.sendSupportReply = async (entry, text, question) => { sent.push({ text, question }) }
  await s.begin('customer-A', 'unsafe')
  s.support.capture('customer-A', 'Let me check that for you.')
  assert.equal(await s.support.holdCard('customer-A', 'q:q-1', 'Pick one:\n1. Option A\n2. Option B'), true)
  await s.support.finish('customer-A')
  const card = s.rt.state.questions['staff-main']
  assert.ok(card.detail.includes('Let me check that for you.'))
  assert.ok(card.detail.includes('1. Option A'))
  await s.support.admin('decide', { id: card.supportDraft.id, action: 'approve', body: { expected_version: card.supportDraft.expected_version } }, { staff: true, actor: 'staff' })
  assert.equal(sent.length, 2)
  assert.ok(sent[1].text.includes('Let me check that for you.'))
  assert.ok(sent[1].text.includes('1. Option A'))
  assert.deepEqual(sent[1].question, { sessionId: 'customer-A', id: 'q-1' })
})

test('uncited policy question card is still held when preceded by cited prose', async t => {
  const s = runtime(t)
  await s.support.admin('create', { kind: 'policy', id: 'warranty', body: { title: 'Warranty', text: 'Standard warranty is 12 months.', locale: 'en' } }, { staff: true, actor: 'staff' })
  await s.support.admin('submit', { kind: 'policy', id: 'warranty' }, { staff: true, actor: 'staff' })
  await s.support.admin('publish', { kind: 'policy', id: 'warranty' }, { staff: true, actor: 'staff' })
  await s.begin('customer-A', 'warranty check')
  await s.support.search('customer-A', 'warranty')
  s.support.capture('customer-A', 'Standard warranty is 12 months [warranty@3].')
  assert.equal(await s.support.holdCard('customer-A', 'q:q-2', 'Which warranty option do you prefer?\n1. Standard\n2. Extended'), true)
  const card = s.rt.state.questions['staff-main']
  assert.ok(card.detail.includes('Standard warranty is 12 months'))
  assert.ok(card.detail.includes('Which warranty option do you prefer?'))
})

test('generic question card is held together with preceding uncited policy prose', async t => {
  const s = runtime(t)
  await s.begin('customer-A', 'hello')
  s.support.capture('customer-A', 'Our warranty covers 12 months.')
  assert.equal(await s.support.holdCard('customer-A', 'q:q-3', 'Pick one:\n1. Option A\n2. Option B'), true)
  const card = s.rt.state.questions['staff-main']
  assert.ok(card.detail.includes('Our warranty covers 12 months.'))
  assert.ok(card.detail.includes('1. Option A'))
})

test('routing-only triage cases do not break escalation list, cards or recovery', async t => {
  const s = runtime(t)
  await s.bank({ action: 'log', customer: 'customer-A', summary: 'plain routing case', routed_to: 'quote', reason: 'matched' }, { botId: 'main', sessionId: 'staff-main' })
  await s.begin('customer-A', 'scam refund 100 CNY')
  await s.finish('customer-A', 'held draft')
  const items = await s.support.admin('escalations', {}, { staff: true, actor: 'staff' })
  assert.equal(items.items.length, 1)
  await s.support.recover()
  assert.equal(s.rt.state.questions['staff-main']?.supportDraft?.id, items.items[0].id)
})

test('closing a rejected or undeliverable case marks it terminal and removes it from review', async t => {
  const s = runtime(t)
  await s.begin('customer-A', 'scam refund 100 CNY')
  await s.finish('customer-A', 'held draft')
  const [item] = (await s.support.admin('escalations', {}, { staff: true, actor: 'staff' })).items
  await s.support.admin('decide', { id: item.id, action: 'reject', body: { expected_version: item.support.draft_version } }, { staff: true, actor: 'staff' })
  assert.equal((await s.support.admin('escalations', {}, { staff: true, actor: 'staff' })).items.length, 1)
  const closed = await s.support.admin('decide', { id: item.id, action: 'close', body: { expected_version: item.support.draft_version } }, { staff: true, actor: 'staff' })
  assert.equal(closed.support.status, 'closed')
  assert.equal((await s.support.admin('escalations', {}, { staff: true, actor: 'staff' })).items.length, 0)
})

test('startup makes interrupted sends reviewable without retrying them', async t => {
  const s = runtime(t)
  const id = await s.begin('customer-A', 'unsafe')
  await s.finish('customer-A', 'PRIVATE DRAFT')
  await s.bank.supportSave(id, entry => { entry.support.status = 'sending'; return entry })
  const restarted = createSupport(s.rt, s.bank)
  await restarted.recover()
  const entry = (await restarted.admin('escalations', {}, actor)).items[0]
  assert.equal(entry.support.status, 'delivery_unknown')
  assert.match(entry.support.delivery_error, /before delivery was confirmed/)
  assert.equal(s.rt.state.questions['staff-main'], undefined)
  await assert.rejects(restarted.admin('decide', { id, action: 'approve', body: { expected_version: entry.support.draft_version } }, actor), /Check delivery/)
  assert.deepEqual(s.delivered.map(entry => entry.text), [SUPPORT_HOLDING])
})

test('connector failures, mismatches, missing citations and explicit/vote handoffs hold replies independently of confidence', async t => {
  const s = runtime(t, { lookup: async () => ({ available: true, mismatch: true }) })
  await s.begin('customer-A', 'my order status')
  await s.support.flag('customer-A', ['model_uncertain', 'vote_handoff'], [{ confidence: 1, valid: true }])
  await s.finish('customer-A', 'answer')
  const entry = (await s.support.admin('escalations', {}, actor)).items[0]
  assert.ok(entry.support.triggers.includes('data_mismatch'))
  assert.ok(entry.support.triggers.includes('model_uncertain'))
  assert.ok(entry.support.triggers.includes('vote_handoff'))
  const fail = runtime(t, { lookup: async () => { throw new Error('offline') } })
  await fail.begin('customer-A', 'my order')
  await fail.finish('customer-A', 'answer')
  assert.ok((await fail.bank.supportCases())[0].support.triggers.includes('lookup_unavailable'))
  await fail.begin('customer-B', 'warranty policy')
  await fail.support.search('customer-B', 'zzzzzzzz')
  await fail.finish('customer-B', 'unfounded policy answer')
  assert.ok((await fail.bank.supportCases()).at(-1).support.triggers.includes('no_applicable_policy'))
})

test('staff definitions remain byte-identical to the reviewed integration; the policy tool is customer-only', async t => {
  const f = fixture(t)
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home: f.home })
  t.after(() => ctx.dispose())
  await rt.load()
  const defs = JSON.stringify(rt.teamTools.filter(tool => !['message_bot', 'support_policy'].includes(tool.name)))
  // The reviewed coordination and result-reader additions are the only changes to the
  // PR16 staff snapshot: continuous_run is added; ask_user and read_own_chat are updated.
  assert.equal(Buffer.byteLength(defs), 54527)
  assert.equal(createHash('sha256').update(defs).digest('hex'), 'b28a064cd26ff0b6b5be802d95a96dab38f1ee9a326a540a89787311ba5d591e')
  const tool = rt.teamTools.find(tool => tool.name === 'support_policy')
  assert.match(await tool.execute({ action: 'search', query: 'policy' }, { agent: { id: 'staff' } }), /Only customer/)
})

test('support channel registry routes by explicit channel or fallback matcher', async t => {
  const s = runtime(t)
  delete s.rt.sendSupportReply
  const via = []
  s.rt.supportChannels = createSupportChannels()
  s.rt.supportChannels.register('im', {
    matches: entry => !entry?.support?.origin?.channel || entry.support.origin.channel === 'im',
    sendReply: async (entry, text) => { via.push({ channel: 'im', chatKey: entry.customer_source.chatKey, text }) },
  })
  s.rt.supportChannels.register('website', {
    sendReply: async (entry, text) => { via.push({ channel: 'website', chatKey: entry.customer_source.chatKey, text }) },
  })
  await s.support.begin('customer-A', 'hello', { connId: 'wecom', chatKey: 'customer-A', binding: 'bot:main' }, 'main')
  await s.finish('customer-A', 'reply via im')
  const baseId = s.rt.customerIdentityOf
  s.rt.customerIdentityOf = id => id === 'customer-B' ? { connId: 'web:tenant1', chatKey: 'visitor-1' } : baseId(id)
  await s.support.begin('customer-B', 'hello', { channel: 'website', connId: 'web:tenant1', chatKey: 'visitor-1', binding: 'bot:main' }, 'main')
  await s.finish('customer-B', 'reply via web')
  assert.deepEqual(via, [
    { channel: 'im', chatKey: 'customer-A', text: 'reply via im' },
    { channel: 'website', chatKey: 'visitor-1', text: 'reply via web' },
  ])
  s.rt.supportChannels.unregister('website')
  await assert.rejects(() => s.rt.supportChannels.sendReply({ support: { origin: { channel: 'website' } } }, 'hi'),
    error => error.status === 409)
})

test('unified staff review queue orders handoffs and drafts FIFO and advances across both', async t => {
  const s = runtime(t)
  // Seed an older pending routing handoff
  await s.bank.supportSave('handoff-1', () => ({
    id: 'handoff-1', created: 100, summary: 'older routing disagreement',
    votes: [{ judge: 'm1', valid: true, route: 'quote', confidence: 0.4, reason: 'unsure' }],
    handoff: { status: 'pending', botId: 'main', routes: ['quote'], candidates: [{ route: 'quote', runtime: 'ds-bot', target: 'Quote', available: true }] },
  }))
  // Create a newer pending support draft
  await s.begin('customer-A', 'scam refund 100 CNY')
  await s.finish('customer-A', 'held draft')
  await s.support.syncQueue()
  assert.equal(s.rt.state.questions['staff-main']?.id, 'triage-handoff-1')

  // Admin queue lists both in FIFO order
  const q = await s.support.admin('queue', {}, { staff: true, actor: 'staff' })
  assert.deepEqual(q.items.map(item => item.kind), ['routing_handoff', 'support_draft'])

  // Clearing the handoff card reconciles it as handled and advances to the waiting support draft
  delete s.rt.state.questions['staff-main']
  await s.support.syncQueue()
  assert.ok(s.rt.state.questions['staff-main']?.supportDraft)
  const qAfter = await s.support.admin('queue', {}, { staff: true, actor: 'staff' })
  assert.deepEqual(qAfter.items.map(item => item.kind), ['support_draft'])
})
