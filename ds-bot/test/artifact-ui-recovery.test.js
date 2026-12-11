import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { install as installArtifacts } from '../src/host/artifacts.js'
import { install as installChannel } from '../src/host/channel.js'
import { teamActions } from '../src/client/team-actions.js'

function harness(t) {
  const home = mkdtempSync(join(tmpdir(), 'artifact-ui-'))
  let locked = false
  const disposers = []
  const rt = {
    home, state: { artifacts: {}, bots: {}, rooms: {}, agents: {}, questions: {}, views: {}, prefs: {} }, teamTools: [],
    ctx: { on: () => () => {}, effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
      connection: { fetch: { register: () => () => {} } } },
    warn() {}, noteFailure: failure => console.error(failure.stack), phoneServe() {}, refresh: async () => {}, load: async () => {}, save: async () => {},
    readOnly: () => locked ? 'Read-only team' : undefined,
    redactSecrets: text => text.replace(/fake-secret/g, '[REDACTED]'),
  }
  installArtifacts(rt)
  installChannel(rt)
  t.after(async () => { for (const dispose of disposers) await dispose(); rmSync(home, { recursive: true, force: true }) })
  const call = async (endpoint, body) => {
    const reply = await rt.channelCall(endpoint, body)
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
    return reply.value
  }
  return { rt, home, lock: () => { locked = true }, call, actions: teamActions({ call, after: promise => promise }) }
}

test('artifact controls use the real host channel to create, list, read and delete a slug', async t => {
  const { home, actions } = harness(t)
  assert.deepEqual(await actions.artifactList(), { artifacts: [] })
  const created = await actions.artifactSave({ title: 'Design note', content: 'fake-secret <private>hidden</private> visible', kind: 'note', baseVersion: 0 })
  assert.equal(created.slug, 'design-note')
  const { artifacts } = await actions.artifactList()
  assert.equal(artifacts[0].slug, 'design-note')
  const saved = await actions.artifactGet('design-note')
  assert.equal(saved.version, 1)
  assert.ok(saved.content.includes('visible'))
  assert.ok(!saved.content.includes('hidden') && !saved.content.includes('fake-secret'))
  assert.match(readFileSync(join(home, 'artifacts/design-note.md'), 'utf8'), /visible/)
  assert.deepEqual(await actions.artifactDelete('design-note'), { slug: 'design-note', deleted: true })
  assert.equal(existsSync(join(home, 'artifacts/design-note.md')), false)
  await assert.rejects(actions.artifactGet('design-note'), /No such artifact/)
})

test('duplicate names refuse to overwrite, and invalid or read-only requests report errors', async t => {
  const { actions, call, lock } = harness(t)
  await actions.artifactSave({ title: 'Design note', content: 'original', baseVersion: 0 })
  await assert.rejects(actions.artifactSave({ title: 'Design note', content: 'duplicate', baseVersion: 0 }), /version 1, not 0/)
  assert.equal((await actions.artifactGet('design-note')).content, 'original')
  await assert.rejects(actions.artifactSave({ title: 'Other', content: '' }), /no content/)
  await assert.rejects(call('artifact-delete', {}), /Choose an artifact/)
  await assert.rejects(actions.artifactDelete('absent'), /No artifact/)
  lock()
  assert.equal((await actions.artifactGet('design-note')).content, 'original')
  await assert.rejects(actions.artifactDelete('design-note'), /Read-only team/)
  await assert.rejects(actions.artifactSave({ title: 'New', content: 'x' }), /Read-only team/)
  assert.equal((await actions.artifactList()).artifacts.length, 1)
})

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/client/capability-settings.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent', external: ['react', 'react-dom'],
})
const module = { exports: {} }
let hook = 0
let slots = []
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => { const n = hook++; if (!(n in slots)) slots[n] = initial; return [slots[n], value => { slots[n] = typeof value === 'function' ? value(slots[n]) : value }] },
  useRef: current => { const n = hook++; return slots[n] ??= { current } }, useEffect() {}, useLayoutEffect() {},
  useMemo: make => make(), useCallback: fn => fn, Fragment: Symbol('Fragment'),
}
runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: () => react })
const { CapabilitiesPage } = module.exports
const walk = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(walk) : [node, ...walk(node.props?.children)]
const text = node => typeof node === 'string' ? node : Array.isArray(node) ? node.map(text).join('') : text(node?.props?.children ?? '')
const button = (tree, label) => walk(tree).find(node => node.type === 'button' && text(node) === label)
const component = (fn, props) => { hook = 0; return fn(props) }
function library() {
  slots = []
  const caps = () => component(CapabilitiesPage, { roster: {}, actions: {}, run: p => p })
  assert.ok(button(caps(), 'Add capability'))
  button(caps(), 'Artifacts').props.onClick()
  const panel = walk(caps()).find(node => node.type?.name === 'ArtifactLibrary')
  assert.ok(panel)
  slots = []
  return panel.type
}

test('artifact tab shows shared library, preserves failed creation draft, and confirms deletion by slug', async t => {
  const { rt, actions } = harness(t)
  const ArtifactLibrary = library()
  const calls = []
  const wrapped = { ...actions, artifactDelete: slug => { calls.push(slug); return actions.artifactDelete(slug) } }
  const render = () => component(ArtifactLibrary, { roster: { artifacts: rt.artifactsView() }, actions: wrapped })
  assert.match(text(render()), /shared with the whole team/)
  button(render(), 'Add artifact').props.onClick()
  walk(render()).find(node => node.type === 'input').props.onChange({ target: { value: 'Design note' } })
  walk(render()).find(node => node.type === 'textarea').props.onChange({ target: { value: 'text' } })
  const submit = () => walk(render()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await submit()
  assert.equal(rt.artifactsView().length, 1)
  assert.match(text(render()), /Design note.*note · v1/)
  await button(render(), 'Read').props.onClick()
  assert.ok(walk(render()).some(node => node.type === 'pre' && text(node) === 'text'))
  button(render(), 'Add artifact').props.onClick()
  walk(render()).find(node => node.type === 'input').props.onChange({ target: { value: 'Design note' } })
  walk(render()).find(node => node.type === 'textarea').props.onChange({ target: { value: 'second' } })
  await submit()
  assert.ok(walk(render()).some(node => node.props?.role === 'alert'))
  assert.equal(walk(render()).find(node => node.type === 'textarea').props.value, 'second')
  button(render(), 'Cancel').props.onClick()
  button(render(), 'Delete').props.onClick()
  assert.deepEqual(calls, [])
  await button(render(), 'Click again to delete.').props.onClick()
  assert.deepEqual(calls, ['design-note'])
  assert.match(text(render()), /No artifacts saved/)
  assert.equal(walk(render()).some(node => node.type === 'pre'), false)
})

test('read-only artifact library keeps reads but hides writes', () => {
  const ArtifactLibrary = library()
  const tree = component(ArtifactLibrary, { roster: { readOnly: 'Read-only team', artifacts: [{ slug: 'a', title: 'Note', kind: 'note', version: 1 }] }, actions: {} })
  assert.ok(button(tree, 'Read'))
  assert.equal(button(tree, 'Add artifact'), undefined)
  assert.equal(button(tree, 'Delete'), undefined)
})
