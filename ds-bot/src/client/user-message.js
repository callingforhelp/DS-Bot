import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import * as ui from './dsh-primitives.js'
import { fileChunks } from '../shared/file-chunks.js'
import { audioMimeOf, isAudioFile } from '../shared/audio-files.js'
import { presentedFileName } from '../shared/group-replies.js'
import { imPlatform } from '../shared/im-platforms.js'
import { mentionSpans } from '../shared/mentions.js'
import { detectSecrets, maskSecrets, projectSecretsToSlice } from '../shared/secret-mask.js'
import { call } from './api.js'
import { BotMark } from './mark.js'
import { CheckIcon, CopyIcon, EyeIcon, FileIcon, HideIcon, PauseIcon, ResumeIcon, SpinnerIcon } from './icons.js'
import { dateLocale, t } from './i18n.js'
import { noHover } from './motion.js'
import { clockLabel, messageClock } from './text.js'
import { useFold } from './fold.js'

const EMPTY_REVEALED_SECRETS = new Set()

// -------------------------------------------------------------------------
// The user's own messages. DS Bot owns the row (fold, time, IM tag, copy, steering
// mark); how the contents are drawn depends on the DSH release:
// - Before DSH 0.2.1-alpha.3 the primitives projected user text (`projectUserText`),
//   and DS Bot drew the rest itself. DSH draws every "@word" there as a file reference
//   cut at the first space, so "@新 Bot" showed as a file "新": Bot mentions are cut out
//   first, by the rule the group host calls them with.
// - Since then DSH draws user contents by its `conversation.chat.user.content` factory,
//   for a caller that owns the row, and user text by rules (a Bot mention is one of
//   them). DS Bot hands it the part of the text the fold shows.
// The bubble used to mount only with the projection, so from 0.2.1-alpha.3 on it did
// not mount at all and long user messages stopped folding (#1616).

const projects = typeof ui.projectUserText === 'function'

// `drawsUserContent`: the host has the user-content factory (it has a user-text registry).
export const canDrawUserMessages = (drawsUserContent = false) => projects || drawsUserContent

// Other plugins mark where a message came from (Liveshare: "From <name> in a shared
// Session") in `conversation.chat.user.before`. DSH's own user row declares that slot,
// and only the entry that declares a slot may render it, so a row DS Bot draws cannot
// show those marks. While any plugin has a mark there, DS Bot leaves the user rows to
// DSH (the marks show, long messages do not fold); otherwise it draws them. Marks can
// register after DS Bot, so the choice follows the slot.
export const USER_SOURCE_SLOT = 'conversation.chat.user.before'

export function installUserBubble(slots, drawRows) {
  let dispose
  const refresh = () => {
    const marked = slots.entries(USER_SOURCE_SLOT).length > 0
    if (marked && dispose !== undefined) {
      dispose()
      dispose = undefined
    } else if (!marked && dispose === undefined) {
      dispose = drawRows()
    }
  }
  const unsubscribe = slots.subscribe(USER_SOURCE_SLOT, refresh)
  try { refresh() } catch (error) { unsubscribe(); throw error }
  return () => { unsubscribe(); dispose?.() }
}

export function contentParts(content) {
  const texts = []
  const attachments = []
  const rest = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else if ((block?.type === 'image' || block?.type === 'file') && block.attachment !== undefined) attachments.push(block)
    else rest.push(block)
  }
  // Joined as the group host joins them, so a mention never spans two blocks here only.
  return { text: texts.join('\n'), attachments, rest }
}

// The contents as DSH's own user row prepares them for its content factory: its text
// joins the blocks with nothing between them, and the facts feed its text rules.
export function hostContent(content, { referenceLabels, skillNames } = {}) {
  const texts = []
  const attachments = []
  const extraBlocks = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else if (block?.type === 'image' && block.attachment !== undefined) attachments.push({ type: 'image', image: { attachment: block.attachment } })
    else if (block?.type === 'file' && block.attachment !== undefined) attachments.push({ type: 'file', file: block.attachment })
    else extraBlocks.push(block)
  }
  return {
    text: texts.join(''),
    attachments,
    extraBlocks,
    facts: { ...(referenceLabels === undefined ? {} : { sessionLabels: referenceLabels }), ...(skillNames === undefined ? {} : { skillNames }) },
  }
}

// In a group only its members are called; elsewhere a mention opens that Bot's chat.
export function mentionableBots(roster, sessionId) {
  const room = roster.roomsById[sessionId]
  if (room) return room.members.map(id => roster.byId[id]).filter(Boolean)
  return roster.byId[sessionId] ? roster.bots : []
}

// Runs of plain text and Bot mentions, in order.
export function userTextParts(text, bots, referenceLabels = []) {
  const parts = []
  let cursor = 0
  for (const span of mentionSpans(text, bots, { references: referenceLabels })) {
    if (!span.bot) continue
    if (span.start > cursor) parts.push({ text: text.slice(cursor, span.start) })
    parts.push({ bot: span.bot, label: text.slice(span.start + 1, span.end) })
    cursor = span.end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) })
  return parts
}

function renderProjectedSegment(text, keyPrefix, bots, referenceLabels, skillNames, references, actions) {
  return userTextParts(text, bots, referenceLabels).map((part, index) => (part.bot
    ? h('button', { key: `${keyPrefix}:${index}`, type: 'button', className: 'bt-umention', title: `@${part.bot.name}`, onClick: () => actions.openSession(part.bot.id) },
      h(BotMark, { bot: part.bot, size: 16 }), part.label)
    : h(Fragment, { key: `${keyPrefix}:${index}` }, ui.projectUserText(part.text, referenceLabels, skillNames, 'skill', references))))
}

function UserText({ text, fullText, fullSecrets, revealedSecrets, onToggleSecret, bots, referenceLabels, skillNames, references, actions }) {
  const secretSpans = fullSecrets && fullSecrets.length > 0
    ? projectSecretsToSlice(fullText ?? text, text, fullSecrets)
    : []
  if (secretSpans.length === 0) {
    return renderProjectedSegment(text, 'p', bots, referenceLabels, skillNames, references, actions)
  }
  const nodes = []
  let cursor = 0
  for (let i = 0; i < secretSpans.length; i += 1) {
    const span = secretSpans[i]
    if (span.start > cursor) {
      nodes.push(...renderProjectedSegment(text.slice(cursor, span.start), `t${i}`, bots, referenceLabels, skillNames, references, actions))
    }
    const isOpen = Boolean(revealedSecrets?.has(span.key))
    const label = isOpen ? t('Hide secret') : t('Reveal secret')
    nodes.push(h('span', {
      key: `s:${span.key}:${i}`,
      className: `dsb-secret${isOpen ? ' is-revealed' : ''}`,
      'data-secret-masked': isOpen ? undefined : '',
    },
    h('span', { className: 'dsb-secret-val' }, isOpen ? span.raw : span.masked),
    h('button', {
      type: 'button',
      className: 'dsb-secret-toggle',
      'aria-pressed': isOpen,
      'aria-label': label,
      title: label,
      onClick: (event) => { event?.stopPropagation?.(); onToggleSecret?.(span.key) },
    }, isOpen ? h(HideIcon) : h(EyeIcon))))
    cursor = span.end
  }
  if (cursor < text.length) {
    nodes.push(...renderProjectedSegment(text.slice(cursor), 'end', bots, referenceLabels, skillNames, references, actions))
  }
  return nodes
}

// A Bot mention in a bubble DSH draws itself (DSH 0.2.2-rc.1 and later draw user text by
// rules; see user-text-rule.js). Only a Bot this chat can call is drawn as one: the rule
// matches every Bot of the team, so any other name stays the text it was typed as.
export function BotMention({ node, raw, interactive, sessionId, useRoster, actions }) {
  const bot = useRoster(roster => mentionableBots(roster, sessionId).find(item => item.id === node.data.botId))
  if (!bot) return raw
  const mark = h(BotMark, { bot, size: 16 })
  return interactive
    ? h('button', { type: 'button', className: 'bt-umention', title: `@${bot.name}`, onClick: () => actions.openSession(bot.id) }, mark, node.data.label)
    : h('span', { className: 'bt-umention', 'data-static': '', title: `@${bot.name}` }, mark, node.data.label)
}

export async function readAudioAttachment(callApi, sessionId, file) {
  if (file?.attachmentId === undefined) throw new Error('audio attachment has no id')
  const parts = []
  let mime = audioMimeOf(file)
  let size = file.bytes
  let name = file.name
  for await (const part of fileChunks(callApi, { sessionId, attachmentId: String(file.attachmentId) })) {
    parts.push(part.data)
    mime ??= part.mime
    size = part.size ?? size
    name = part.name ?? name
  }
  return { parts, mime, size, name }
}

const fileOf = attachment => attachment?.file ?? attachment?.attachment
const audioAttachment = attachment => attachment?.type === 'file' && isAudioFile(fileOf(attachment))
const splitAudioAttachments = (attachments) => {
  const audio = []
  const rest = []
  for (const attachment of attachments ?? []) (audioAttachment(attachment) ? audio : rest).push(attachment)
  return { audio, rest }
}

const voiceTime = (value) => {
  if (!Number.isFinite(value) || value < 0) return '--:--'
  const total = Math.floor(value)
  const minutes = Math.floor(total / 60)
  const seconds = String(total % 60).padStart(2, '0')
  return minutes < 60
    ? `${minutes}:${seconds}`
    : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${seconds}`
}

let activeVoiceAudio = null

export function VoiceAudio({ file, sessionId, actions }) {
  const [clip, setClip] = useState(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(undefined)
  const audioRef = useRef(null)
  const urlRef = useRef(null)
  const mountedRef = useRef(true)
  const loadingRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (audioRef.current !== null) {
        if (activeVoiceAudio === audioRef.current) activeVoiceAudio = null
        audioRef.current.pause()
      }
      if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current)
    }
  }, [])
  const loadAndPlay = async () => {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    try {
      let url = urlRef.current
      if (url === null) {
        const { parts, mime } = await readAudioAttachment(call, sessionId, file)
        url = URL.createObjectURL(new Blob(parts, { type: mime ?? 'application/octet-stream' }))
        if (!mountedRef.current) {
          URL.revokeObjectURL(url)
          return
        }
        urlRef.current = url
        setClip({ url })
      }
      const audio = audioRef.current
      if (audio === null) return
      if (activeVoiceAudio !== null && activeVoiceAudio !== audio) activeVoiceAudio.pause()
      activeVoiceAudio = audio
      audio.src = url
      await audio.play()
    } catch {
      if (mountedRef.current) {
        setFailed(true)
        actions?.notice?.(t('Could not load this audio'))
      }
    } finally {
      loadingRef.current = false
      if (mountedRef.current) setLoading(false)
    }
  }
  const seekable = clip !== null && !failed
  const toggle = () => {
    const audio = audioRef.current
    if (audio === null || loading) return
    if (playing) {
      audio.pause()
      return
    }
    if (failed) setFailed(false)
    if (clip === null) {
      void loadAndPlay()
      return
    }
    if (activeVoiceAudio !== null && activeVoiceAudio !== audio) activeVoiceAudio.pause()
    activeVoiceAudio = audio
    void audio.play().catch(() => {
      setFailed(true)
      actions?.notice?.(t('Could not load this audio'))
    })
  }
  const state = failed ? 'failed' : playing ? 'playing' : loading ? 'loading' : clip === null ? 'idle' : 'ready'
  const actionLabel = playing ? t('Pause audio') : t('Play audio')
  return h('span', { className: 'bt-voice-clip', 'data-audio-state': state, title: file.name },
    h('audio', {
      ref: audioRef,
      // The first play assigns src imperatively; a React rewrite of the same src
      // starts a new load and aborts that play request.
      preload: 'metadata',
      hidden: true,
      onLoadedMetadata: event => setDuration(event.currentTarget.duration),
      onTimeUpdate: event => setTime(event.currentTarget.currentTime),
      onPlay: () => setPlaying(true),
      onPause: (event) => {
        if (activeVoiceAudio === event.currentTarget) activeVoiceAudio = null
        setPlaying(false)
      },
      onEnded: (event) => {
        event.currentTarget.currentTime = 0
        setTime(0)
        setPlaying(false)
        if (activeVoiceAudio === event.currentTarget) activeVoiceAudio = null
      },
      onError: () => {
        setFailed(true)
        actions?.notice?.(t('Could not load this audio'))
      },
    }),
    h('button', {
      type: 'button',
      className: 'bt-voice-clip-button',
      'aria-label': actionLabel,
      title: actionLabel,
      disabled: loading,
      onClick: toggle,
    }, failed ? h(FileIcon) : playing ? h(PauseIcon) : loading ? h(SpinnerIcon) : h(ResumeIcon)),
    h('input', {
      className: 'bt-voice-clip-progress',
      type: 'range',
      min: 0,
      max: Number.isFinite(duration) && duration > 0 ? duration : 1,
      step: 0.01,
      value: Number.isFinite(duration) && duration > 0 ? Math.min(time, duration) : 0,
      disabled: !seekable,
      'aria-label': file.name,
      onChange: (event) => {
        const next = Number(event.target.value)
        if (audioRef.current !== null && Number.isFinite(next)) audioRef.current.currentTime = next
        setTime(Number.isFinite(next) ? next : 0)
      },
    }),
    h('span', { className: 'bt-voice-clip-time' }, voiceTime(Number.isFinite(duration) ? time : undefined), ' / ', voiceTime(duration)))
}

export function Attachments({ attachments, renderMessageImages, sessionId, actions }) {
  const compact = attachments.length > 1
  return h('div', { className: 'bt-uattach' }, attachments.map((block, index) => {
    if (block.type === 'image') {
      return renderMessageImages ? h(Fragment, { key: index }, renderMessageImages({ images: [{ attachment: block.attachment }], align: 'end', compact })) : null
    }
    const file = block.attachment
    if (isAudioFile(file)) return h(VoiceAudio, { key: file.attachmentId ?? index, file, sessionId, actions })
    const meta = [ui.fileExtension?.(file.name)?.toUpperCase().slice(0, 8), ui.fileSizeText?.(file.bytes)].filter(Boolean).join(' · ')
    return h('span', { key: index, className: 'bt-ufile', title: file.name },
      ui.FileTypeIcon ? h(ui.FileTypeIcon, { path: file.name, className: 'bt-ufile-icon' }) : null,
      h('span', { className: 'bt-ufile-text' }, h('span', { className: 'bt-ufile-name' }, file.name), meta ? h('span', { className: 'bt-ufile-meta' }, meta) : null))
  }))
}

async function savePresentedFile(target) {
  const parts = []
  let saved
  for await (const part of fileChunks(call, target)) { parts.push(part.data); saved = part }
  const url = URL.createObjectURL(new Blob(parts, { type: saved.mime }))
  const link = Object.assign(document.createElement('a'), { href: url, download: saved.name })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

// The files a Bot presented in a group, as cards like the files the user sends (#975).
// A card opens its file in the side panel when an opener is available; on web or when
// opening fails and a presented locator exists, it falls back to downloading the bytes.
export function PresentedFiles({ files, openFile, actions }) {
  if (!files?.length) return null
  return h('div', { className: 'bt-pfiles' }, files.map((file) => {
    const name = file.name || presentedFileName(file.path)
    const meta = file.description ?? ui.fileExtension?.(name)?.toUpperCase().slice(0, 8)
    const icon = ui.FileTypeIcon
      ? h(ui.FileTypeIcon, { key: 'icon', path: name, className: 'bt-ufile-icon' })
      : h('span', { key: 'icon', className: 'bt-ufile-icon bt-pfile-ico', 'aria-hidden': true }, h(FileIcon))
    const body = [
      icon,
      h('span', { key: 'text', className: 'bt-ufile-text' },
        h('span', { className: 'bt-ufile-name' }, name),
        meta ? h('span', { className: 'bt-ufile-meta' }, meta) : null),
    ]
    const target = typeof file.sessionId === 'string' && file.sessionId !== '' && Number.isInteger(file.seq) && Number.isInteger(file.index)
      ? { sessionId: file.sessionId, seq: file.seq, index: file.index }
      : null
    const canOpen = typeof openFile === 'function' || typeof actions?.openFile === 'function'
    if (!canOpen && target === null) return h('span', { key: file.path, className: 'bt-ufile', title: file.path }, body)
    const open = () => {
      const fallback = target !== null ? () => savePresentedFile(target) : undefined
      const attempt = typeof openFile === 'function'
        ? Promise.resolve().then(() => openFile(file.path))
        : typeof actions?.openFile === 'function'
          ? Promise.resolve().then(() => actions.openFile(file.sessionId
            ? { path: file.path, sessionId: file.sessionId, ...(fallback ? { onUnavailable: fallback } : {}) }
            : (fallback ? { path: file.path, onUnavailable: fallback } : file.path)))
          : savePresentedFile(target)
      void attempt
        .catch(() => (canOpen && target !== null ? savePresentedFile(target) : Promise.reject(new Error())))
        .catch(() => { actions?.notice?.(t('Could not save this file')) })
    }
    return h('button', { key: file.path, type: 'button', className: 'bt-ufile bt-pfile', title: file.path, 'aria-label': t('Open {name}', { name }), onClick: open }, body)
  }))
}

function CopyButton({ text }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void navigator.clipboard?.writeText(text)?.then(() => { setCopied(true); setTimeout(() => setCopied(false), 1000) })
  }
  return h('button', { type: 'button', className: 'bt-tool', 'aria-label': copied ? t('Copied') : t('Copy'), title: copied ? t('Copied') : t('Copy'), onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon))
}

const clock = time => (typeof time === 'number' ? new Date(time).toLocaleTimeString(dateLocale(), { hour: 'numeric', minute: '2-digit' }) : undefined)

// A message that came in over IM or the local API names its source: "via Telegram" or "via API · <Token>".
export const viaOf = (source, roster) => {
  const rpcId = source?.rpcId
  if (typeof rpcId !== 'string') return undefined
  if (rpcId.startsWith('im:')) return rpcId.split(':')[1]
  if (rpcId.startsWith('api:')) {
    const keyId = rpcId.split(':')[1]
    const tokenName = roster?.api?.tokens?.find(item => item.keyId === keyId)?.name
    return tokenName ? `api:${tokenName}` : 'api'
  }
  return undefined
}
export const ViaTag = ({ via }) => {
  if (via === 'api') return h('span', { className: 'bt-uvia' }, t('via {platform}', { platform: 'API' }))
  if (typeof via === 'string' && via.startsWith('api:')) {
    return h('span', { className: 'bt-uvia' }, t('via API · {name}', { name: via.slice(4) }))
  }
  return h('span', { className: 'bt-uvia' }, t('via {platform}', { platform: t(imPlatform(via)?.name ?? via) }))
}

// Before DSH 0.2.1-alpha.3: DS Bot draws the attachments, the text and the other blocks.
function ProjectedContent({ data, text, shown, folded, control, fullSecrets, revealedSecrets, onToggleSecret, roster, sessionId, actions, renderMessageImages, openFile, openSkill, onClick }) {
  const { attachments, rest } = contentParts(data.content)
  const referenceLabels = data.referenceLabels ?? []
  const references = openFile && openSkill ? { openFile, openSkill } : undefined
  const body = h(UserText, {
    text: shown,
    fullText: text,
    fullSecrets,
    revealedSecrets,
    onToggleSecret,
    bots: mentionableBots(roster, sessionId),
    referenceLabels,
    skillNames: data.skillNames ?? [],
    references,
    actions,
  })
  return h(Fragment, null,
    attachments.length > 0 ? h(Attachments, { attachments, renderMessageImages, sessionId, actions }) : null,
    text !== '' || rest.length > 0 ? h('div', { className: 'bt-ubody', title: clock(data.time), 'data-folded': folded || undefined, 'data-text-interaction-source': text !== '' ? '' : undefined, onClick },
      control ? h('div', { className: 'bt-fold-body' }, body) : body,
      control,
      rest.map((block, index) => (ui.JsonBlock ? h(ui.JsonBlock, { key: index, label: t('Content'), payload: block }) : null))) : null,
    referenceLabels.length > 0 ? h('div', { className: 'bt-urefs' }, t('Referenced {labels}', { labels: referenceLabels.join(t(', ')) })) : null)
}

// Since DSH 0.2.1-alpha.3: the host's content factory draws the attachments, the part of
// the text the fold shows (with every text rule: files, skills, conversations, Bot
// mentions) and the other blocks, in its own bubble. The fold control sits under it.
// The reference line is DS Bot's, so the fold's fade lands on the text, the last thing
// the factory draws.
function HostContent({ data, prepared, shown, folded, control, loadImage, renderFactorySlot, sessionId, actions, onClick }) {
  const referenceLabels = data.referenceLabels ?? []
  const { audio, rest } = splitAudioAttachments(prepared.attachments)
  const players = audio.map((attachment, index) => h(VoiceAudio, { key: fileOf(attachment)?.attachmentId ?? index, file: fileOf(attachment), sessionId, actions }))
  const references = referenceLabels.length > 0 ? h('div', { className: 'bt-urefs' }, t('Referenced {labels}', { labels: referenceLabels.join(t(', ')) })) : null
  if (players.length > 0 && rest.length === 0 && prepared.extraBlocks.length === 0) {
    const transcript = renderFactorySlot('conversation.user.text', { text: shown, facts: prepared.facts, interactive: true })
    const bubble = h('div', { className: 'bt-voice-message', 'data-folded': folded || undefined },
      h('div', { className: 'bt-voice-clip-row' }, players),
      shown === '' ? null : h('div', { className: 'bt-voice-transcript', 'data-text-interaction-source': '' }, transcript))
    return h(Fragment, null,
      h('div', { className: 'bt-uhost', title: clock(data.time), onClick },
        control ? h('div', { className: 'bt-fold-body' }, bubble) : bubble,
        control),
      references)
  }
  const content = renderFactorySlot('conversation.chat.user.content', {
    content: { text: shown, attachments: rest, extraBlocks: prepared.extraBlocks },
    loadImage,
    facts: prepared.facts,
    interactive: true,
  })
  return h(Fragment, null,
    players.length > 0 ? h('div', { className: 'bt-uattach' }, players) : null,
    h('div', { className: 'bt-uhost', title: clock(data.time), 'data-folded': folded || undefined, onClick },
      control ? h('div', { className: 'bt-fold-body' }, content) : content,
      control),
    references)
}

const USER_ROSTER_FIELDS = ['bots', 'byId', 'roomsById', 'imVia', 'apiVia', 'api']

// A sent message, or one that joined a running turn ("steering").
export function UserMessageCell({ node, sessionId, useRoster, actions, renderMessageImages, openFile, openSkill, loadImage, renderFactorySlot }) {
  const data = node.data ?? {}
  const prev = useRef(null)
  const picked = useRoster((value) => {
    if (!projects) {
      const apiName = value.apiVia?.[sessionId]?.[data.seq]
      return (apiName ? `api:${apiName}` : undefined) ?? viaOf(data.source, value) ?? value.imVia?.[sessionId]?.[data.seq]
    }
    const last = prev.current
    if (last !== null && value !== null && value !== undefined && USER_ROSTER_FIELDS.every(key => last[key] === value[key])) return last
    prev.current = value
    return value
  })
  const roster = projects ? picked : null
  const apiName = projects ? roster.apiVia?.[sessionId]?.[data.seq] : undefined
  const prepared = projects ? undefined : hostContent(data.content, data)
  const text = prepared?.text ?? contentParts(data.content).text
  const steering = node.kind === 'steering'
  const sentAt = Number.isFinite(data.time) ? messageClock(data.time) : undefined
  const via = projects
    ? ((apiName ? `api:${apiName}` : undefined) ?? viaOf(data.source, roster) ?? roster.imVia?.[sessionId]?.[data.seq])
    : picked
  const { shown, folded, control } = useFold(text, { markdown: false })
  const fullSecrets = useMemo(() => detectSecrets(text), [text])
  const [revealedSecrets, setRevealedSecrets] = useState(EMPTY_REVEALED_SECRETS)
  useEffect(() => {
    setRevealedSecrets(prev => (prev.size === 0 ? prev : EMPTY_REVEALED_SECRETS))
  }, [text])
  const toggleSecret = (key) => {
    setRevealedSecrets((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const copyText = useMemo(
    () => (fullSecrets.length > 0 ? maskSecrets(text, revealedSecrets) : text),
    [text, fullSecrets, revealedSecrets],
  )
  const row = useRef(null)
  // Touch has no hover: a tap on the bubble opens its copy tool, a tap elsewhere closes it.
  const [toolsOpen, setToolsOpen] = useState(false)
  useEffect(() => {
    if (!toolsOpen) return undefined
    const onDown = (event) => { if (!row.current?.contains(event.target)) setToolsOpen(false) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('touchstart', onDown)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('touchstart', onDown) }
  }, [toolsOpen])
  const tapTools = (event) => {
    if (!noHover() || event.target instanceof Element && event.target.closest('a,button,input,textarea,select,pre,code,[role=button],[role=link]')) return
    setToolsOpen(value => !value)
  }
  const fold = { data, text, shown, folded, control, onClick: tapTools }
  return h('div', { ref: row, className: 'bt-umsg', 'data-steering': steering || undefined },
    h('div', { className: 'bt-ustack' },
      prepared === undefined
        ? h(ProjectedContent, { ...fold, fullSecrets, revealedSecrets, onToggleSecret: toggleSecret, roster, sessionId, actions, renderMessageImages, openFile, openSkill })
        : h(HostContent, { ...fold, prepared, loadImage, renderFactorySlot, sessionId, actions }),
      (sentAt || via) ? h('div', { className: 'bt-utime', title: clockLabel(data.time) }, ...(via ? [h(ViaTag, { key: 'via', via })] : []), sentAt) : null),
    text === '' ? null : h('div', { className: 'bt-utools', 'data-open': toolsOpen || undefined }, h(CopyButton, { text: copyText })))
}

export const USER_MESSAGE_CSS = `
.bt-umsg{display:flex;flex-direction:row-reverse;align-items:center;justify-content:flex-start;gap:4px}
.bt-ustack{min-width:0;max-width:calc(var(--bt-msg-w) * 100%);display:flex;flex-direction:column;align-items:flex-end;gap:8px}
.bt-ubody{max-width:100%;box-sizing:border-box;background:var(--bt-user);color:var(--bt-user-ink);border-radius:12px;padding:7px 12px;font-size:var(--dsh-content-font-size,14px);line-height:calc(var(--dsh-content-font-size,14px) + 10px);white-space:pre-wrap;word-break:break-word;text-wrap:pretty;text-autospace:normal}
.bt-ubody a{color:inherit}
/* The host's content stack sits in DS Bot's: the width follows --bt-msg-w (the user's
   message width) through .bt-ustack, not the host's own cap. The fold control goes
   under the stack, at its right edge. */
.bt-uhost{max-width:100%;min-width:0;display:flex;flex-direction:column;align-items:flex-end}
.bt-uhost [class*="_userStack"]{max-width:100%}
.bt-uhost>.bt-fold{color:var(--bt-ink-3)}
.bt-umention{display:inline-flex;align-items:center;gap:3px;vertical-align:-3px;max-width:100%;padding:0 1px;border:0;background:none;color:inherit;font:inherit;font-weight:600;line-height:inherit;cursor:pointer;border-radius:6px;white-space:nowrap}
.bt-umention:hover{text-decoration:underline;text-underline-offset:2px}
.bt-umention[data-static]{cursor:inherit}
.bt-umention[data-static]:hover{text-decoration:none}
.bt-umention>:first-child{flex:none}
.bt-uattach{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;max-width:100%}
.bt-ufile{display:inline-flex;align-items:center;gap:10px;box-sizing:border-box;width:240px;min-height:64px;padding:8px 12px;border-radius:12px;border:.5px solid var(--bt-line-2);background:var(--bt-card)}
.bt-ufile-icon{flex:none;width:28px;height:28px}
.bt-ufile-text{display:flex;flex-direction:column;min-width:0}
.bt-ufile-name{font-size:14px;line-height:22px;font-weight:500;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-ufile-meta{font-size:12px;line-height:15px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-voice-message{max-width:100%;box-sizing:border-box;background:var(--bt-user);color:var(--bt-user-ink);border-radius:12px;padding:8px;display:flex;flex-direction:column;gap:8px;font-size:var(--dsh-content-font-size,14px);line-height:calc(var(--dsh-content-font-size,14px) + 10px)}
.bt-voice-clip-row{display:flex;flex-wrap:wrap;gap:8px;max-width:100%}
.bt-voice-clip{display:inline-flex;align-items:center;gap:10px;box-sizing:border-box;width:280px;max-width:100%;min-height:56px;padding:8px 10px;border-radius:12px;border:.5px solid var(--bt-line-2);background:var(--bt-card);color:var(--bt-ink)}
.bt-voice-message .bt-voice-clip{border-color:color-mix(in srgb,var(--bt-user-ink) 22%,transparent);background:color-mix(in srgb,var(--bt-user-ink) 7%,transparent);color:inherit}
.bt-voice-clip-button{flex:none;width:36px;height:36px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:50%;corner-shape:round;background:var(--bt-accent);color:var(--bt-accent-ink);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-voice-clip-button:disabled{background:var(--bt-hover);color:var(--bt-ink-3);cursor:default}
.bt-voice-message .bt-voice-clip-button:disabled{background:color-mix(in srgb,var(--bt-user-ink) 12%,transparent);color:color-mix(in srgb,var(--bt-user-ink) 48%,transparent)}
.bt-voice-clip-button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-voice-clip-button svg{width:16px;height:16px}
.bt-voice-clip-progress{flex:1;min-width:0;height:28px;margin:0;accent-color:var(--bt-accent);cursor:pointer}
.bt-voice-clip-progress:disabled{cursor:default;opacity:.55}
.bt-voice-clip-time{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-voice-message .bt-voice-clip-time{color:inherit;opacity:.66}
.bt-voice-transcript{padding:0 4px 2px;white-space:pre-wrap;word-break:break-word;text-wrap:pretty;text-autospace:normal}
.bt-voice-transcript a{color:inherit}
.bt-pfiles{display:flex;flex-wrap:wrap;gap:8px;max-width:100%}
.bt-pfiles-row{display:flex;align-items:flex-end;gap:8px;max-width:100%}
.bt-pfiles-row>.bt-lead{margin-bottom:3px}
body:not([data-bt-layout=flat]) .bt-group-msg>.bt-pfiles{margin-left:30px}
.bt-pfile{font:inherit;color:inherit;text-align:start;cursor:pointer;transition:background-color .12s ease}
.bt-pfile:hover{background:var(--bt-hover)}
.bt-pfile:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-pfile-ico{display:inline-flex;align-items:center;justify-content:center;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-pfile-ico svg{width:15px;height:15px}
.bt-urefs{font-size:13px;line-height:18px;color:var(--bt-ink-3)}
.bt-uvia{display:inline-block;margin-right:6px;padding:0 6px;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink-3);font-size:11px;line-height:16px;vertical-align:1px}
.bt-utools{display:flex;flex:none;gap:2px;opacity:0;visibility:hidden;transition:opacity .12s ease,visibility .12s}
.bt-umsg:hover .bt-utools,.bt-umsg:focus-within .bt-utools{opacity:1;visibility:visible}
.dsb-secret{display:inline;border-radius:4px;padding:1px 4px;background:color-mix(in srgb,currentColor 10%,transparent);box-decoration-break:clone;-webkit-box-decoration-break:clone}
.dsb-secret.is-revealed{background:color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.dsb-secret-val{font-family:var(--bt-mono,ui-monospace,"SF Mono",Menlo,Consolas,monospace);font-size:.92em;overflow-wrap:anywhere;word-break:break-word}
.dsb-secret-toggle{position:relative;display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;width:20px;height:20px;margin-left:3px;padding:0;border:0;border-radius:6px;background:none;color:inherit;opacity:.78;cursor:pointer}
.dsb-secret-toggle::after{content:"";position:absolute;inset:-4px}
.dsb-secret-toggle:hover{background:color-mix(in srgb,currentColor 14%,transparent);opacity:1}
.dsb-secret-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px;opacity:1}
.dsb-secret-toggle svg{width:13px;height:13px}
`
