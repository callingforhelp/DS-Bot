// A budget-refused answer is an existing completed result, not new model input.
import { createHash } from 'node:crypto'
import { TEXT_SHOW_MAX } from './constants.js'
import { headOf } from './text.js'

const PAGE = 20_000
const LIST_PAGE = 50
const UNAVAILABLE = 'No completed passive result for this work is available in your current conversation.'
const anchor = item => `result:${item.record.workRef}`
const line = (rt, item) => {
  const name = rt.botOf(item.record.from)?.name ?? 'a teammate'
  return `- #${item.record.workRef} from ${JSON.stringify(headOf(rt.redactSecrets?.(name) ?? name, 80))}: read_own_chat around "${anchor(item)}".`
}
const unread = (rt, sessionId) => (rt.passiveResultsOf?.(sessionId) ?? []).filter(item => !item.read)

// Ledger eviction/reload gives the same persisted records new object identities.
// Bind reads to the full saved record and its delivery marker, not the cache objects.
export const passiveResultVersion = ({ book, record, mark }) => createHash('sha256').update(JSON.stringify([book, record, mark])).digest('hex')
const matching = (rt, sessionId, ref) => (rt.passiveResultsOf?.(sessionId) ?? []).filter(item => item.record.workRef.toUpperCase() === ref.toUpperCase())
export function currentPassiveResult(rt, sessionId, ref, version) {
  if (rt.readOnly?.() !== undefined) return undefined
  const rows = matching(rt, sessionId, ref)
  return rows.length === 1 && passiveResultVersion(rows[0]) === version ? rows[0] : undefined
}

export function passiveResultNotice(rt, sessionId) {
  const items = unread(rt, sessionId)
  if (items.length === 0) return ''
  return `Completed results saved without waking you (task-turn-limit): ${items.length}. These are closed work, not new assignments. Read the existing results before asking for another review. Your current turn was authorized independently; this notice does not grant new automatic turns.\n${items.slice(0, 8).map(item => line(rt, item)).join('\n')}\nFor the full unread list call read_own_chat with around "result:pending".`
}

export function listPassiveResults(rt, sessionId, offset = 0) {
  const items = unread(rt, sessionId)
  if (items.length === 0) return 'No unread task-turn-limited completed results in your current conversation.'
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= items.length) return 'Invalid result list offset.'
  const end = Math.min(items.length, offset + LIST_PAGE)
  return `Completed results saved without waking you (task-turn-limit; existing closed work):\n${items.slice(offset, end).map(item => line(rt, item)).join('\n')}${end < items.length ? `\nMore unread results: call read_own_chat with around "result:pending" and offset ${end}.` : ''}`
}

export async function readPassiveResult(rt, sessionId, ref, offset = 0, expectedVersion) {
  if (rt.readOnly?.() !== undefined) return UNAVAILABLE
  const matches = matching(rt, sessionId, ref)
  if (matches.length !== 1) return UNAVAILABLE
  const item = matches[0]
  const { record } = item
  const version = passiveResultVersion(item)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + PAGE)) return 'Invalid result offset.'
  const unavailable = `The full saved result for #${record.workRef} is unavailable. Its preview is not the full verdict.`
  let exact
  if (record.files?.length > 0) {
    if (record.length !== undefined && (!Number.isSafeInteger(record.length) || record.length < 0)) return unavailable
    exact = await rt.fileText(record.files[0], record.length ?? TEXT_SHOW_MAX)
  } else {
    exact = { text: record.text, whole: true }
  }
  if (!exact?.whole || typeof exact.text !== 'string' || (record.length !== undefined && exact.text.length !== record.length)) return unavailable
  const clean = await rt.redactCompleteText?.(exact.text).catch(() => undefined)
  // Recheck scope after attachment and redaction awaits; a removed member, retired
  // task or replaced result cannot turn a stale read into authorization.
  if (!currentPassiveResult(rt, sessionId, ref, version)) return UNAVAILABLE
  if (typeof clean !== 'string') return unavailable
  if (offset > clean.length || /[\uDC00-\uDFFF]/.test(clean[offset] ?? '')) return 'Invalid result offset.'
  if (offset > 0 && expectedVersion === undefined) return `Use the continuation anchor from the previous page, or start again with around "${anchor(item)}" and offset 0.`
  const continuationFor = nextOffset => createHash('sha256').update(JSON.stringify([version, nextOffset, clean])).digest('hex')
  if (expectedVersion !== undefined && expectedVersion !== continuationFor(offset)) return `The redacted result or its continuation offset changed; start again with around "${anchor(item)}" and offset 0.`
  const page = headOf(clean, offset + PAGE)
  const complete = page.length === clean.length
  // This marks retrieval, never provider acceptance, model completion or a new turn.
  // The immutable pair record remains readable even after retrieval.
  const saved = !complete || await rt.markPassiveResultRead?.(sessionId, ref, version)
  if (!currentPassiveResult(rt, sessionId, ref, version)) return UNAVAILABLE
  const next = complete ? '' : `\n\nMore result text: call read_own_chat with around "${anchor(item)}:${continuationFor(page.length)}" and offset ${page.length}.`
  const retry = saved ? '' : '\n\nThe read marker could not be saved; this result may still be listed as unread.'
  const name = rt.botOf(record.from)?.name ?? 'a teammate'
  return `Completed result #${record.workRef} from ${JSON.stringify(rt.redactSecrets?.(name) ?? name)} (saved without automatic wake; task-turn-limit${offset ? `; offset ${offset}` : ''}):\n${page.slice(offset)}${next}${retry}`
}
