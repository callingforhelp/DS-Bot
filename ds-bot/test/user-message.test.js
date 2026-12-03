import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The user's own bubble on both sides of DSH 0.2.1-alpha.3: before it, the primitives
// projected user text (`projectUserText`); since, the host draws user contents by the
// `conversation.chat.user.content` factory it hands every slot (#1616).
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = await build({
  stdin: { contents: "export * from './src/client/user-message.js'", resolveDir: root },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

// Hooks keep their state between renders, so a click and the render after it can be followed.
let hooks = []
let at = 0
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (initial) => {
    const index = at++
    if (!(index in hooks)) hooks[index] = initial
    return [hooks[index], (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
  },
  useMemo: make => make(), useCallback: fn => fn, useEffect: () => {}, useLayoutEffect: () => {},
  useRef: current => ({ current }), useId: () => 'um-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
}
const clipboardWrites = []
const load = (primitives) => {
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports,
    navigator: {
      clipboard: {
        writeText: (value) => {
          clipboardWrites.push(value)
          return Promise.resolve()
        },
      },
    },
    setTimeout: () => 0,
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    require: (name) => {
      const platform = { react, 'react-dom': { createPortal: node => node }, '@deepseek-ai/dsh-client-ui-primitives': primitives }
      if (!(name in platform)) throw new Error(`no platform module ${name}`)
      return platform[name]
    },
  })
  return module.exports
}
// The DSH the tests pin (0.2.2-rc.5) and every release since 0.2.1-alpha.3: no projection.
const current = load({ MarkdownText: () => null, UserTextRun: ({ text }) => text })
// A release before 0.2.1-alpha.3, which projected user text itself.
const older = load({ MarkdownText: () => null, projectUserText: text => [`projected:${text}`] })

const find = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (node === null || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.children, match)]
}
// Renders the named components of an element tree, leaving the rest as elements.
const expand = (node, names) => {
  if (Array.isArray(node)) return node.flatMap(child => expand(child, names))
  if (node === null || typeof node !== 'object') return node
  if (names.includes(node.type?.name)) return expand(node.type({ ...node.props, children: node.children }), names)
  return { ...node, children: node.children.map(child => expand(child, names)) }
}
const words = node => (Array.isArray(node) ? node.map(words).join('')
  : node === null || typeof node !== 'object' ? String(node ?? '') : node.children.map(words).join(''))
const lines = count => Array.from({ length: count }, (_, index) => `第 ${index + 1} 行`).join('\n')

const roster = { bots: [], byId: { b: { id: 'b', name: 'Writer' } }, roomsById: { room: { members: ['b'] } } }
// What the host hands a chat node: its own render seats beside the node.
const hostProps = (content, { sessionId = 'room', data = {} } = {}) => {
  const drawn = []
  return {
    drawn,
    props: {
      node: { kind: 'user', data: { content, time: 1_700_000_000_000, ...data } },
      sessionId,
      useRoster: select => select(roster),
      actions: {},
      loadImage: () => 'image-url',
      renderFactorySlot: (name, input) => { drawn.push({ name, input }); return { type: `factory:${name}`, props: input, children: [] } },
    },
  }
}
const render = (exports, props) => { at = 0; return expand(exports.UserMessageCell(props), ['UserText', 'ProjectedContent', 'HostContent', 'Attachments']) }
const fresh = () => { hooks = [] }

test('the bubble mounts on a DSH with the old text projection or with a user-text registry', () => {
  assert.equal(current.canDrawUserMessages(true), true)
  assert.equal(older.canDrawUserMessages(false), true)
  // Neither: DSH keeps its own bubble.
  assert.equal(current.canDrawUserMessages(false), false)
})

test('on a current DSH a long message folds, and the host draws only the part shown', async () => {
  fresh()
  const text = lines(60)
  const { props, drawn } = hostProps([{ type: 'text', text }])
  const folded = render(current, props)
  const [content] = drawn.filter(item => item.name === 'conversation.chat.user.content')
  assert.ok(content, 'the host content factory draws the text')
  assert.equal(content.input.content.text, lines(10))
  assert.equal(content.input.interactive, true)
  assert.equal(find(folded, node => node.props?.['data-folded'] === true).length, 1)
  const [show] = find(folded, node => node.type === 'button' && node.props.className === 'bt-more')
  assert.match(words(show), /Show all/)
  await show.props.onClick()
  drawn.length = 0
  render(current, props)
  assert.equal(drawn.find(item => item.name === 'conversation.chat.user.content').input.content.text, text)
})

test('a short message is drawn whole with no fold control', () => {
  fresh()
  const { props, drawn } = hostProps([{ type: 'text', text: '你好' }])
  const tree = render(current, props)
  assert.equal(drawn[0].input.content.text, '你好')
  assert.equal(find(tree, node => node.props?.className === 'bt-more').length, 0)
})

test('attachments, references and skills go to the host as it draws them itself', () => {
  fresh()
  const image = { attachmentId: 'i1', name: 'chart.png' }
  const file = { attachmentId: 'f1', name: 'notes.pdf', bytes: 10 }
  const extra = { type: 'tool-result', id: 'x' }
  const { props, drawn } = hostProps([
    { type: 'text', text: '看 @Docs' }, { type: 'image', attachment: image }, { type: 'file', attachment: file }, extra,
  ], { data: { referenceLabels: ['Docs'], skillNames: ['pdf'] } })
  const tree = render(current, props)
  const { input } = drawn.find(item => item.name === 'conversation.chat.user.content')
  // The reference line is DS Bot's, under the host's stack, so a fold's fade lands on the text.
  assert.deepEqual(JSON.parse(JSON.stringify(input.content)), {
    text: '看 @Docs',
    attachments: [{ type: 'image', image: { attachment: image } }, { type: 'file', file }],
    extraBlocks: [extra],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(input.facts)), { sessionLabels: ['Docs'], skillNames: ['pdf'] })
  assert.equal(input.loadImage, props.loadImage)
  assert.equal(input.interactive, true)
  assert.match(words(find(tree, node => node.props?.className === 'bt-urefs')[0]), /Docs/)
})

test('audio file attachments become DS Bot voice players and leave the host factory', () => {
  fresh()
  const voice = { attachmentId: 'a1', name: 'voice-message-1.wav', bytes: 32044 }
  const pdf = { attachmentId: 'f1', name: 'notes.pdf', bytes: 10 }
  const { props, drawn } = hostProps([
    { type: 'file', attachment: voice }, { type: 'file', attachment: pdf }, { type: 'text', text: 'spoken words' },
  ])
  const tree = render(current, props)
  const { input } = drawn.find(item => item.name === 'conversation.chat.user.content')
  assert.deepEqual(JSON.parse(JSON.stringify(input.content.attachments)), [{ type: 'file', file: pdf }], 'ordinary files still use the host file chip')
  const players = find(tree, node => node.type?.name === 'VoiceAudio')
  assert.equal(players.length, 1, 'the wav renders through DS Bot instead of the generic host chip')
  assert.equal(players[0].props.file, voice)
  assert.equal(players[0].props.sessionId, 'room')
})

test('the old projection path also renders audio attachments as voice players', () => {
  fresh()
  const voice = { attachmentId: 'a1', name: 'voice-message-1.wav', bytes: 32044 }
  const { props } = hostProps([{ type: 'file', attachment: voice }, { type: 'text', text: 'spoken words' }])
  const tree = render(older, props)
  const players = find(tree, node => node.type?.name === 'VoiceAudio')
  assert.equal(players.length, 1)
  assert.equal(players[0].props.file, voice)
})

test('readAudioAttachment assembles file chunks and keeps the audio mime from the filename', async () => {
  const bytes = Uint8Array.from([1, 2, 3, 4])
  const calls = []
  const callApi = async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    return { name: 'voice-message-1.wav', mime: 'application/octet-stream', bytes: btoa(String.fromCharCode(...bytes)), size: bytes.length, version: 'v1', nextOffset: bytes.length, done: true }
  }
  const result = await current.readAudioAttachment(callApi, 's1', { attachmentId: 'a1', name: 'voice-message-1.wav', bytes: bytes.length })
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].payload)), { sessionId: 's1', attachmentId: 'a1', offset: 0 })
  assert.equal(result.mime, 'audio/wav')
  assert.equal(result.parts.length, 1)
  assert.deepEqual([...result.parts[0]], [...bytes])
})

test('text blocks join as the host joins them, and no facts are made up', () => {
  fresh()
  const { props, drawn } = hostProps([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])
  render(current, props)
  const { input } = drawn[0]
  assert.equal(input.content.text, 'ab')
  assert.deepEqual(JSON.parse(JSON.stringify(input.facts)), {})
})

test('a voice-only message is one bubble with the player and its transcript', () => {
  fresh()
  const voice = { attachmentId: 'voice-1', name: 'voice-message-1.wav', bytes: 1200 }
  const { props, drawn } = hostProps([
    { type: 'file', attachment: voice }, { type: 'text', text: 'the spoken words' },
  ])
  const tree = expand(render(current, props), ['VoiceAudio'])
  assert.equal(drawn.some(item => item.name === 'conversation.chat.user.content'), false, 'a pure voice message does not split through the generic content factory')
  const textFactory = drawn.find(item => item.name === 'conversation.user.text')
  assert.ok(textFactory, 'the transcript still uses the host user-text rules')
  assert.equal(textFactory.input.text, 'the spoken words')
  const bubble = find(tree, node => node.props?.className === 'bt-voice-message')
  assert.equal(bubble.length, 1, 'one unified voice bubble renders')
  assert.equal(find(bubble, node => node.props?.className === 'bt-voice-clip').length, 1, 'the player lives inside that bubble')
  assert.equal(find(bubble, node => node.props?.['data-text-interaction-source'] !== undefined).length, 1, 'the transcript remains quotable')
  assert.equal(find(tree, node => node.props?.className === 'bt-voice-clip')[0].props['data-audio-state'], 'idle', 'audio bytes are not downloaded before the user plays them')
})

test('an audio-only voice message carries no empty transcript surface', () => {
  fresh()
  const voice = { attachmentId: 'voice-only', name: 'voice-message-only.wav', bytes: 1200 }
  const { props } = hostProps([{ type: 'file', attachment: voice }])
  const tree = expand(render(current, props), ['VoiceAudio'])
  const bubble = find(tree, node => node.props?.className === 'bt-voice-message')
  assert.equal(bubble.length, 1)
  assert.equal(find(bubble, node => node.props?.className === 'bt-voice-clip').length, 1)
  assert.equal(find(bubble, node => node.props?.className === 'bt-voice-transcript').length, 0)
})

test('a voice file leaves the host file lane and renders as an audio player beside the transcript', () => {
  fresh()
  const voice = { attachmentId: 'voice-1', name: 'voice-message-1.wav', bytes: 1200 }
  const pdf = { attachmentId: 'pdf-1', name: 'notes.pdf', bytes: 10 }
  const { props, drawn } = hostProps([
    { type: 'file', attachment: voice }, { type: 'file', attachment: pdf }, { type: 'text', text: 'the spoken words' },
  ])
  const tree = expand(render(current, props), ['VoiceAudio'])
  const { input } = drawn.find(item => item.name === 'conversation.chat.user.content')
  assert.deepEqual(JSON.parse(JSON.stringify(input.content.attachments)), [{ type: 'file', file: pdf }], 'ordinary files still use the host attachment row')
  assert.equal(input.content.text, 'the spoken words', 'the transcription stays canonical inside the same bubble')
  const players = find(tree, node => node.props?.className === 'bt-voice-clip')
  assert.equal(players.length, 1)
  assert.equal(players[0].props['data-audio-state'], 'idle')
})

test('every common audio attachment filename is a player, while other files stay chips', () => {
  for (const name of ['voice.wav', 'note.mp3', 'memo.m4a', 'sound.ogg', 'music.flac', 'compressed.weba']) {
    fresh()
    const file = { attachmentId: `a-${name}`, name, bytes: 4 }
    const { props, drawn } = hostProps([{ type: 'file', attachment: file }, { type: 'text', text: 'x' }])
    const tree = render(current, props)
    assert.equal(drawn.some(item => item.name === 'conversation.chat.user.content'), false, `${name} should leave the generic file lane`)
    assert.equal(find(tree, node => node.type?.name === 'VoiceAudio').length, 1, `${name} should render as audio`)
  }
  for (const videoName of ['clip.mp4', 'movie.webm']) {
    fresh()
    const video = { attachmentId: `video-${videoName}`, name: videoName, bytes: 4 }
    const { props, drawn } = hostProps([{ type: 'file', attachment: video }, { type: 'text', text: 'x' }])
    render(current, props)
    const contentCall = drawn.find(item => item.name === 'conversation.chat.user.content')
    assert.deepEqual(JSON.parse(JSON.stringify(contentCall.input.content.attachments)), [{ type: 'file', file: video }], `${videoName} is video or ambiguous, so it stays a file chip`)
  }
})

test('the shell keeps the time, the copy of the whole text and the steering mark', () => {
  fresh()
  const text = lines(60)
  const { props } = hostProps([{ type: 'text', text }])
  const tree = render(current, { ...props, node: { ...props.node, kind: 'steering' } })
  assert.equal(find(tree, node => node.props?.className === 'bt-utime').length, 1)
  assert.equal(find(tree, node => node.props?.['data-steering'] === true).length, 1)
  const [copy] = find(tree, node => node.type?.name === 'CopyButton')
  assert.equal(copy.props.text, text)
})

test('on a current DSH the host bubble is the one text source, so a quote is not doubled', () => {
  fresh()
  const { props } = hostProps([{ type: 'text', text: lines(60) }])
  const tree = render(current, props)
  assert.equal(find(tree, node => node.props?.['data-text-interaction-source'] !== undefined).length, 0)
})

// A slot registry with the two calls installUserBubble makes.
const registry = () => {
  const entries = new Map()
  const listeners = new Map()
  const notify = key => { for (const fn of listeners.get(key) ?? []) fn() }
  return {
    listeners,
    entries: key => entries.get(key) ?? [],
    subscribe: (key, fn) => {
      listeners.set(key, new Set([...(listeners.get(key) ?? []), fn]))
      return () => listeners.get(key).delete(fn)
    },
    add: (key, entry) => { entries.set(key, [...(entries.get(key) ?? []), entry]); notify(key) },
    remove: (key, entry) => { entries.set(key, (entries.get(key) ?? []).filter(item => item !== entry)); notify(key) },
  }
}

test('DS Bot draws the user rows only while no plugin marks where a message came from', () => {
  const slots = registry()
  let drawn = 0
  const draw = () => { drawn += 1; return () => { drawn -= 1 } }
  const off = current.installUserBubble(slots, draw)
  assert.equal(drawn, 1, 'no source marks: DS Bot draws the rows')
  // A source mark that registers later (Liveshare) takes the rows back to DSH's own,
  // which renders the mark; only that row declares the slot it lives in.
  const mark = { component: () => null }
  slots.add(current.USER_SOURCE_SLOT, mark)
  assert.equal(drawn, 0)
  slots.add(current.USER_SOURCE_SLOT, { component: () => null })
  assert.equal(drawn, 0)
  slots.remove(current.USER_SOURCE_SLOT, mark)
  assert.equal(drawn, 0, 'one mark is still there')
  slots.remove(current.USER_SOURCE_SLOT, slots.entries(current.USER_SOURCE_SLOT)[0])
  assert.equal(drawn, 1, 'the last mark gone: DS Bot draws again')
  off()
  assert.equal(drawn, 0)
  assert.equal(slots.listeners.get(current.USER_SOURCE_SLOT).size, 0)
})

test('a source mark already there when DS Bot installs keeps DSH\'s own rows', () => {
  const slots = registry()
  slots.add(current.USER_SOURCE_SLOT, { component: () => null })
  let drawn = 0
  const off = current.installUserBubble(slots, () => { drawn += 1; return () => { drawn -= 1 } })
  assert.equal(drawn, 0)
  off()
  assert.equal(drawn, 0)
})

test('an older DSH still draws the text through its projection, folded', () => {
  fresh()
  const { props, drawn } = hostProps([{ type: 'text', text: lines(60) }])
  const tree = render(older, props)
  assert.equal(drawn.length, 0)
  assert.match(words(tree), /projected:第 1 行/)
  assert.doesNotMatch(words(tree), /第 11 行/)
  assert.equal(find(tree, node => node.props?.['data-folded'] === true).length, 1)
})

test('API messages display via API · TokenName from apiVia and post-restart roster.api.tokens in both DSH modes', () => {
  const expandVia = (mod, props) => {
    at = 0
    return expand(mod.UserMessageCell(props), ['UserText', 'ProjectedContent', 'HostContent', 'ViaTag'])
  }
  for (const [label, mod] of [['current', current], ['older', older]]) {
    // 1. Live in-memory apiVia takes precedence over generic source.rpcId
    fresh()
    const liveRoster = {
      ...roster,
      apiVia: { room: { 7: 'Claude Code' } },
      api: { tokens: [{ keyId: 'k1', name: 'Renamed Later' }] },
    }
    const live = hostProps([{ type: 'text', text: 'hi' }], {
      data: { seq: 7, source: { kind: 'user', rpcId: 'api:k1:run_1' } },
    })
    let pickedValue
    live.props.useRoster = (select) => {
      pickedValue = select(liveRoster)
      return pickedValue
    }
    const liveTree = expandVia(mod, live.props)
    const liveVia = find(liveTree, node => node.props?.className === 'bt-uvia')
    assert.equal(liveVia.length, 1, `${label}: live apiVia should render a via badge`)
    assert.match(words(liveVia[0]), /Claude Code/, `${label}: live apiVia must not be shadowed by bare "api"`)
    if (label === 'current') assert.equal(pickedValue, 'api:Claude Code', 'current mode selector must return primitive string for Object.is memoization')

    // 2. Post-restart fallback: apiVia is empty, resolves token name via roster.api.tokens
    fresh()
    const restartRoster = {
      ...roster,
      apiVia: {},
      api: { tokens: [{ keyId: 'k2', name: 'CI Pipeline' }] },
    }
    const restarted = hostProps([{ type: 'text', text: 'hi' }], {
      data: { seq: 9, source: { kind: 'user', rpcId: 'api:k2:run_2' } },
    })
    restarted.props.useRoster = select => select(restartRoster)
    const restartedTree = expandVia(mod, restarted.props)
    const restartedVia = find(restartedTree, node => node.props?.className === 'bt-uvia')
    assert.equal(restartedVia.length, 1, `${label}: post-restart fallback should render a via badge`)
    assert.match(words(restartedVia[0]), /CI Pipeline/, `${label}: post-restart fallback should resolve token name from roster.api.tokens`)
  }
})

test('plugin user-message Copy masks tokens, URL passwords, and PEM keys by default and follows reveal state', async () => {
  const joinStr = (...parts) => parts.join('')
  const token = joinStr('sk-', 'proj9876543210AbCdEfGhIjKlMnOpQr')
  const urlPass = 'TopS3cretDbPass!'
  const pemBegin = joinStr('-----BEGIN ', 'PRIVATE KEY-----')
  const pemEnd = joinStr('-----END ', 'PRIVATE KEY-----')
  const pemBody = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk'
  const pem = `${pemBegin}\n${pemBody}\n${pemEnd}`
  const text = `Use ${token} with https://admin:${urlPass}@db.example.com/app\n${pem}`

  // 1. Current DSH (HostContent): CopyButton receives masked text and never writes raw secrets to clipboard.
  fresh()
  clipboardWrites.length = 0
  const { props: currentProps } = hostProps([{ type: 'text', text }])
  const currentTree = expand(
    current.UserMessageCell(currentProps),
    ['UserText', 'ProjectedContent', 'HostContent', 'CopyButton'],
  )
  const [currentCopyBtn] = find(currentTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  assert.ok(currentCopyBtn, 'current mode renders Copy button')
  currentCopyBtn.props.onClick()
  assert.equal(clipboardWrites.length, 1)
  const copiedCurrent = clipboardWrites[0]
  assert.equal(copiedCurrent.includes(token), false, 'clipboard must never hold raw API token')
  assert.equal(copiedCurrent.includes(urlPass), false, 'clipboard must never hold raw URL password')
  assert.equal(copiedCurrent.includes(pemBody), false, 'clipboard must never hold raw PEM body')
  assert.equal(copiedCurrent.includes('sk-proj9'), true, 'token prefix preserved')
  assert.equal(copiedCurrent.includes('https://admin:'), true, 'URL scheme/user preserved')
  assert.equal(copiedCurrent.includes('@db.example.com/app'), true, 'URL host/path preserved')
  assert.equal(copiedCurrent.includes(pemBegin), true, 'PEM header preserved')

  // 2. Folded long message in current DSH: Copy still masks secrets past the fold cut.
  fresh()
  clipboardWrites.length = 0
  const foldedText = `${lines(20)}\n${text}`
  const { props: foldedProps } = hostProps([{ type: 'text', text: foldedText }])
  const foldedTree = expand(
    current.UserMessageCell(foldedProps),
    ['UserText', 'ProjectedContent', 'HostContent', 'CopyButton'],
  )
  const [foldedCopyBtn] = find(foldedTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  foldedCopyBtn.props.onClick()
  assert.equal(clipboardWrites[0].includes(token), false)
  assert.equal(clipboardWrites[0].includes(urlPass), false)
  assert.equal(clipboardWrites[0].includes(pemBody), false)

  // 3. Legacy ProjectedContent mode: masks secrets in display & Copy, and revealing one secret updates only that secret in Copy.
  fresh()
  clipboardWrites.length = 0
  const { props: olderProps } = hostProps([{ type: 'text', text }])
  const renderOlder = () => {
    at = 0
    return expand(older.UserMessageCell(olderProps), ['UserText', 'ProjectedContent', 'HostContent', 'CopyButton'])
  }
  const maskedTree = renderOlder()
  assert.equal(words(maskedTree).includes(token), false, 'older display masks token')
  assert.equal(words(maskedTree).includes(urlPass), false, 'older display masks URL password')
  assert.equal(words(maskedTree).includes(pemBody), false, 'older display masks PEM body')
  const [olderCopyBefore] = find(maskedTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  olderCopyBefore.props.onClick()
  assert.equal(clipboardWrites[0].includes(token), false)
  assert.equal(clipboardWrites[0].includes(urlPass), false)
  assert.equal(clipboardWrites[0].includes(pemBody), false)

  // Reveal only the first secret (the API token).
  const toggles = find(maskedTree, node => node.type === 'button' && node.props?.className === 'dsb-secret-toggle')
  assert.equal(toggles.length, 3, 'all 3 secrets have independent reveal toggles')
  toggles[0].props.onClick({ stopPropagation() {} })
  const revealedTree = renderOlder()
  assert.equal(words(revealedTree).includes(token), true, 'revealed token displays verbatim')
  assert.equal(words(revealedTree).includes(urlPass), false, 'unrevealed URL password stays masked')
  assert.equal(words(revealedTree).includes(pemBody), false, 'unrevealed PEM stays masked')
  const [olderCopyAfter] = find(revealedTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  olderCopyAfter.props.onClick()
  assert.equal(clipboardWrites[1].includes(token), true, 'Copy includes explicitly revealed token')
  assert.equal(clipboardWrites[1].includes(urlPass), false, 'Copy keeps unrevealed URL password masked')
  assert.equal(clipboardWrites[1].includes(pemBody), false, 'Copy keeps unrevealed PEM masked')
})
