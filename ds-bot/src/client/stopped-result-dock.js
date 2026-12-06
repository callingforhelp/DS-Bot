import { createElement as h, useEffect, useId, useState } from 'react'
import { t } from './i18n.js'

// A result a Bot answered was not allowed to start a turn (the task hit its hop or turn
// limit, or the finding was already tried): the answer is not dropped. It is kept with
// the reason and shown above the composer, so a stopped chain reads as an outcome rather
// than as a Bot that went quiet.

const EMPTY = []

function reasonFor(reason, request) {
  if (request && reason === 'unrecorded-admission') return t('This queued request was saved by an older version and could not be verified.')
  switch (reason) {
    case 'chain-hop-limit':
      return t('It came back after this task reached its hop limit, so no turn started.')
    case 'task-turn-limit':
      return t('It came back after this task used up its turns, so no turn started.')
    case 'finding-attempt-limit':
      return t('This problem was already tried twice, so no turn started.')
    case 'finding-identity-required':
      return t('It came without the finding it fixes, so no turn started.')
    case 'recipient-off':
    case 'recipient-not-selected':
    case 'group-off':
    case 'group-not-selected':
      return t('The response policy did not allow a new turn.')
    default:
      return t('It was kept without starting a turn.')
  }
}

export function StoppedResultCard({ item }) {
  const titleId = useId()
  const fromName = item.fromName ?? t('a Bot')
  const ref = item.workRef ? `#${item.workRef}` : ''
  return h('section', { className: 'bt-q bt-q-raised bt-work-pause', role: 'group', 'aria-labelledby': titleId },
    h('div', { className: 'bt-q-head' },
      h('div', { className: 'bt-q-text' },
        h('p', { className: 'bt-q-title', id: titleId },
          ref ? h('span', { className: 'bt-tag', style: { marginRight: '6px' } }, ref) : null,
          item.request ? t('Request to {name} did not start', { name: fromName }) : t('Stopped result from {name}', { name: fromName })),
        h('div', { className: 'bt-q-detail' }, reasonFor(item.reason, item.request)),
        item.text ? h('div', { className: 'bt-work-pause-goal', style: { whiteSpace: 'pre-wrap' } }, item.text) : null)))
}

// Mounted in conversation.input.dock: the open Bot chat's own stopped results. They are
// read from the Bot's ledger, which no revision bump reaches, so this polls like the
// exchange dialog does.
export function StoppedResultDock({ sessionId, useRoster, actions, enabled }) {
  const isChat = useRoster(roster => enabled ?? (roster.byId?.[sessionId] !== undefined || roster.roomsById?.[sessionId] !== undefined))
  const [loaded, setLoaded] = useState(null)
  useEffect(() => {
    if (!isChat || typeof actions.stoppedResults !== 'function') return undefined
    let stop = false
    let timer
    let seen = ''
    const load = async () => {
      const result = await actions.stoppedResults(sessionId).catch(() => null)
      if (stop) return
      if (Array.isArray(result)) {
        const key = JSON.stringify(result)
        if (key !== seen) { seen = key; setLoaded({ sessionId, items: result }) }
      }
      timer = setTimeout(load, document.hidden ? 15000 : 3000)
    }
    void load()
    return () => { stop = true; clearTimeout(timer) }
  }, [actions, isChat, sessionId])
  const items = isChat && loaded?.sessionId === sessionId ? loaded.items : EMPTY
  if (items.length === 0) return null
  return h('div', { style: { maxHeight: 'min(32vh, 240px)', overflowY: 'auto' } },
    items.toReversed().map(item => h(StoppedResultCard, { key: item.id, item })))
}
