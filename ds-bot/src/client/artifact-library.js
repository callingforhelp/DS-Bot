import { createElement as h, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { PlusIcon } from './icons.js'

export function ArtifactLibrary({ roster, actions }) {
  const artifacts = Object.values(roster.artifacts ?? {}).sort((a, b) => b.updatedAt - a.updatedAt)
  const [draft, setDraft] = useState(null)
  const [detail, setDetail] = useState(null)
  const [confirming, setConfirming] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const perform = async operation => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try { await operation() } catch (failure) { setError(failure?.message ?? String(failure)) }
    finally { pending.current = false; setBusy(false) }
  }
  const save = event => {
    event.preventDefault()
    if (roster.readOnly || !draft?.title.trim() || !draft.content.trim()) return
    return perform(async () => {
      await actions.artifactSave({ title: draft.title.trim(), kind: draft.kind, content: draft.content, baseVersion: 0 })
      setDraft(null)
    })
  }
  const remove = item => {
    if (roster.readOnly || pending.current) return
    if (confirming !== item.slug) { setConfirming(item.slug); return }
    setConfirming('')
    return perform(async () => {
      await actions.artifactDelete(item.slug)
      if (detail?.slug === item.slug) setDetail(null)
    })
  }
  const read = item => perform(async () => {
    setConfirming('')
    setDetail(null)
    setDetail(await actions.artifactGet(item.slug))
  })
  const field = (label, input) => h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
    h('span', { className: 'bt-bs-label' }, t(label)), input)
  return h('div', { className: 'bt-set-section' },
    h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Artifacts')),
      !draft && !roster.readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: busy,
        onClick: () => { setError(''); setConfirming(''); setDraft({ title: '', kind: 'note', content: '' }) } }, h(PlusIcon), t('Add artifact')) : null),
    h('p', { className: 'bt-set-hint' }, t('Artifacts are shared with the whole team. Do not include private information.')),
    error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
    draft ? h('form', { className: 'bt-set-card bt-task-form', onSubmit: save },
      field('Artifact title', h('input', { className: 'bt-input', value: draft.title, required: true, maxLength: 200, disabled: busy || !!roster.readOnly,
        onChange: event => setDraft(previous => ({ ...previous, title: event.target.value })) })),
      field('Type', h('select', { className: 'bt-select', value: draft.kind, disabled: busy || !!roster.readOnly,
        onChange: event => setDraft(previous => ({ ...previous, kind: event.target.value })) },
        ['note', 'spec', 'plan', 'decision', 'handoff'].map(kind => h('option', { key: kind, value: kind }, kind)))),
      field('Content or reference', h('textarea', { className: 'bt-input bt-input-area', rows: 5, value: draft.content, required: true, maxLength: 200000, disabled: busy || !!roster.readOnly,
        onChange: event => setDraft(previous => ({ ...previous, content: event.target.value })) })),
      h('div', { className: 'bt-set-row bt-task-foot' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { setDraft(null); setError('') } }, t('Cancel')),
        h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy || !!roster.readOnly || !draft.title.trim() || !draft.content.trim() }, t('Save')))) : null,
    h('div', { className: 'bt-set-card bt-connectors-card' },
      artifacts.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No artifacts saved')))
        : artifacts.map(item => h('div', { className: 'bt-set-row bt-connector-row', key: item.slug },
          h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, item.title),
            h('span', { className: 'bt-set-hint' }, `${item.kind} · v${item.version}`)),
          h('span', { className: 'bt-connector-actions' },
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => read(item) }, t('Read')),
            !roster.readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => remove(item) },
              confirming === item.slug ? t('Click again to delete.') : t('Delete')) : null)))),
    detail ? h('div', { className: 'bt-set-card' }, h('div', { className: 'bt-set-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, `${detail.title} · v${detail.version}`)),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setDetail(null) }, t('Close'))),
      h('div', { className: 'bt-set-row' }, h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, width: '100%' } }, detail.content))) : null)
}
