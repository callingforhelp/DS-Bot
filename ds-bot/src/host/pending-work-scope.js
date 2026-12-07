// Exact assignment continuity across parts. A work's `goal` is deliberately a
// short display title; the delivered pair ledger (or its attachment) is canonical.
import { createHash } from 'node:crypto'
import { TEXT_SHOW_MAX } from './constants.js'
import { threadCurrentOfPart } from './threads.js'
import { headOf } from './text.js'
import { utf8Bytes } from './handoff-budget.js'

const PAGE = 20_000
const REF_PAGE = 100
const UNAVAILABLE = 'No delivered, open assignment for this work is available in your current conversation.'
const ANCHOR_HEADER = '\n\n## Pending delivered assignments in this conversation\nExisting work, not new requests. Recover the exact scope before acting; never reopen closed work. For the complete current list call read_own_chat with around "work:pending".'
const anchorLine = ref => `\n- #${ref}: call read_own_chat with around "work:${ref}" (follow any next offset).`

function eligibleRecord(rt, sessionId, id, work) {
  if (!work?.ref || !work.from || !work.to || (work.state ?? 'open') !== 'open') return undefined
  if (rt.readOnly?.() !== undefined || !rt.isBotSession?.(sessionId) || rt.selfOf?.(sessionId) !== work.to || rt.groupOwners?.has(sessionId) || rt.taskOwners?.get(sessionId)?.roomId !== undefined) return undefined
  const bot = rt.botOf(work.to)
  if (!bot) return undefined
  const target = work.toSession !== undefined ? threadCurrentOfPart(bot, work.toSession) : rt.chatOf(work.to)
  if (target !== sessionId) return undefined
  if (work.toTaskId !== undefined && rt.taskBySession?.(sessionId)?.task?.id !== work.toTaskId) return undefined
  const record = rt.exchangeOf?.(id, work.from, work.to)
  // exchangeOf sees only delivered pair-ledger records. Never fall back to goal.
  if (record?.role !== 'request' || record.from !== work.from || record.to !== work.to || record.audience === 'user') return undefined
  return record
}

export function pendingAssignmentRefs(rt, sessionId) {
  return Object.entries(rt.state.works ?? {}).filter(([id, work]) => eligibleRecord(rt, sessionId, id, work) !== undefined)
    .map(([, work]) => work.ref)
}

// The compact lookup pointer is fixed handoff overhead. Individual anchors use
// only budget left after that pointer, and need not fit for recovery to work.
export const pendingAssignmentHeader = refs => refs.length > 0 ? ANCHOR_HEADER : ''
export function fitPendingAssignmentAnchors(refs, limit) {
  let text = ''
  let usedBytes = 0
  for (const ref of refs) {
    const line = anchorLine(ref)
    const bytes = utf8Bytes(line)
    if (usedBytes + bytes > limit) break
    text += line
    usedBytes += bytes
  }
  return { text, usedBytes }
}

export function listPendingAssignments(rt, sessionId, offset = 0) {
  const refs = pendingAssignmentRefs(rt, sessionId)
  if (refs.length === 0) return UNAVAILABLE
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= refs.length) return 'Invalid assignment list offset.'
  const end = Math.min(refs.length, offset + REF_PAGE)
  const next = end < refs.length ? `\nMore current assignments: call read_own_chat with around "work:pending" and offset ${end}.` : ''
  return `Current delivered, open assignments (existing work, not new requests):${refs.slice(offset, end).map(anchorLine).join('')}${next}`
}

export async function readPendingAssignment(rt, sessionId, ref, offset = 0, expectedVersion) {
  const resolved = rt.resolveWork?.(ref)
  if (!resolved) return UNAVAILABLE
  const { id, work } = resolved
  const record = eligibleRecord(rt, sessionId, id, work)
  if (!record) return UNAVAILABLE
  const unavailable = `The full original assignment for #${work.ref} is unavailable. Do not act on its short status title; ask the caller for the original scope.`
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + PAGE)) return 'Invalid assignment offset.'
  let exact
  if (record.files?.length > 0) {
    // Read a complete attachment before redacting: secret matches can cross
    // arbitrary page or stream-chunk boundaries. The declared length bounds the read.
    if (record.length !== undefined && (!Number.isSafeInteger(record.length) || record.length < 0)) return unavailable
    exact = await rt.fileText(record.files[0], record.length ?? TEXT_SHOW_MAX)
  } else {
    exact = await rt.exchangeText(record)
  }
  if (!exact?.whole || typeof exact.text !== 'string' || (record.length !== undefined && exact.text.length !== record.length)) return unavailable
  // Never emit a page of the original when the redactor cannot load its store.
  const clean = await rt.redactCompleteText?.(exact.text).catch(() => undefined)
  // Cancellation, ownership changes or closure during either await must not revive it.
  if (rt.resolveWork?.(id)?.work !== work || eligibleRecord(rt, sessionId, id, work) === undefined) return UNAVAILABLE
  if (typeof clean !== 'string') return unavailable
  if (offset > clean.length || /[\uDC00-\uDFFF]/.test(clean[offset] ?? '')) return 'Invalid assignment offset.'
  if (offset > 0 && expectedVersion === undefined) return `Use the continuation anchor from the previous page, or start again with around "work:${work.ref}" and offset 0.`
  const version = createHash('sha256').update(clean).digest('hex')
  if (expectedVersion !== undefined && expectedVersion !== version) return `The redacted assignment changed; start again with around "work:${work.ref}" and offset 0.`
  const page = headOf(clean, offset + PAGE)
  const next = page.length === clean.length ? '' : `\n\nMore assignment text: call read_own_chat with around "work:${work.ref}:${version}" and offset ${page.length} before acting.`
  return `Original delivered assignment for #${work.ref}${offset ? ` (offset ${offset})` : ''}:\n${page.slice(offset)}${next}`
}
