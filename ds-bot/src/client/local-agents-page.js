// The Local agents page: the agent CLIs found on this machine and the custom
// ACP agents the user added. A Bot runs on one of these when the user chooses it:
// on the Create Bot form, or later under Runs on in the Bot's settings.
import { createElement as h, useEffect, useState } from 'react'
import { AgentLogo, shortVersion } from './agent-cards.js'
import { PlusIcon, TrashIcon } from './icons.js'
import { call } from './api.js'
import { t } from './i18n.js'


function AgentForm({ initial, submit, close }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [args, setArgs] = useState((initial?.args ?? []).join(' '))
  const [error, setError] = useState('')
  const save = () => {
    const payload = { name, command, args: args.split(/\s+/).filter(Boolean) }
    submit(payload).then(() => close()).catch(failure => setError(failure?.message ?? String(failure)))
  }
  return h('div', { className: 'bt-set-form' },
    h('label', { className: 'bt-set-field' }, h('span', null, t('Name')), h('input', { className: 'bt-input', value: name, autoFocus: true, onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' }, h('span', null, t('Command')), h('input', { className: 'bt-input bt-la-code-input', value: command, placeholder: 'my-agent', spellCheck: false, onChange: event => setCommand(event.target.value) })),
      h('label', { className: 'bt-set-field' }, h('span', null, t('Arguments')), h('input', { className: 'bt-input bt-la-code-input', value: args, placeholder: 'acp', spellCheck: false, onChange: event => setArgs(event.target.value) }))),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: save }, t('Save'))))
}

// A detected agent's row: logo, name + version, path, and sign-in state. An agent
// that is already signed in or has no sign-in command of its own shows no Sign in
// button; when clicked, the copy result is always visible (#1083).
export function AgentSignInRow({ agent }) {
  const [note, setNote] = useState(null)
  const copy = () => {
    const done = copied => setNote({ copied, command: agent.signIn })
    try {
      const writing = navigator.clipboard?.writeText(agent.signIn)
      if (writing === undefined) { done(false); return }
      void Promise.resolve(writing).then(() => done(true), () => done(false))
    } catch {
      done(false)
    }
  }
  const version = shortVersion(agent.version)
  const canSignIn = Boolean(agent.signIn) && agent.signedIn !== true
  const status = agent.signedIn === true ? t('Signed in') : agent.signedIn === false ? t('Not signed in') : null
  const message = note === null ? null : h('span', {
    className: note.copied ? 'bt-note bt-la-note' : 'bt-note bt-la-note bt-danger',
    role: note.copied ? 'status' : 'alert',
  }, note.copied
    ? t('Sign-in command copied. Run it in a terminal: {command}', { command: note.command })
    : t('Could not copy the sign-in command. Run this in a terminal: {command}', { command: note.command }))
  return h('div', { className: 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, agent.name),
        version ? h('span', { className: 'bt-la-ver' }, version) : null),
      agent.path ? h('span', { className: 'bt-la-path' }, agent.path) : null,
      message),
    status !== null || canSignIn ? h('div', { className: 'bt-set-control bt-la-actions' },
      status !== null ? h('span', { className: 'bt-la-state', 'data-state': String(agent.signedIn) },
        h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), status) : null,
      canSignIn ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Copies the sign-in command'), onClick: copy }, t('Sign in')) : null) : null)
}

function DevinCloudBindingPanel({ run }) {
  const [view, setView] = useState(null)
  const [target, setTarget] = useState('')
  const [cloudSession, setCloudSession] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pickupFor, setPickupFor] = useState(null)
  const [pickupRef, setPickupRef] = useState('')
  const [pickupRepo, setPickupRepo] = useState('')
  const [pickupNote, setPickupNote] = useState('')
  const [pickupBusy, setPickupBusy] = useState(false)
  const [pickupDone, setPickupDone] = useState(null)
  const accept = (data) => {
    setView(data)
    setTarget(current => current || data.targets?.[0]?.botId || '')
    setCloudSession(current => current || data.sessions?.find(session => session.freeMode && !session.archived)?.sessionId || '')
  }
  const load = () => run(call('local-agent-cloud-sessions').then(accept))
  useEffect(() => { void load() }, [])
  const freeSessions = (view?.sessions ?? []).filter(session => session.freeMode && !session.archived)
  const bindings = view?.bindings ?? []
  const bind = () => {
    setError('')
    setBusy(true)
    void run(call('local-agent-cloud-bind', { botId: target, cloudSession, costMode: 'free' }).then(accept))
      .then((ok) => { setBusy(false); if (!ok) setError(t('Binding failed')) })
  }
  const unbind = binding => () => {
    setError('')
    void run(call('local-agent-cloud-unbind', { sessionId: binding.sessionId }).then(accept))
  }
  const pickup = () => {
    if (pickupFor === null) return
    setError('')
    setPickupDone(null)
    setPickupBusy(true)
    let result = null
    void run(call('local-agent-cloud-pickup-local', {
      sessionId: pickupFor.sessionId,
      ref: pickupRef,
      repoPath: pickupRepo,
      note: pickupNote,
    }).then(data => { result = data }))
      .then(ok => {
        setPickupBusy(false)
        if (!ok) return
        setPickupDone({ branch: result?.pickup?.branch, workDir: result?.pickup?.workDir })
        setPickupFor(null)
        setPickupRef('')
        setPickupRepo('')
        setPickupNote('')
        void load()
      })
  }
  const bindingRows = bindings.map(binding => h('div', { key: binding.sessionId, className: 'bt-set-row bt-la-row' },
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, binding.botName ?? binding.sessionId),
        h('span', { className: 'bt-la-ver' }, binding.costMode === 'free' ? t('Free mode') : t('Billed'))),
      h('span', { className: 'bt-la-path' }, binding.cloudSessionTitle ?? binding.cloudSessionId)),
    h('div', { className: 'bt-set-control bt-la-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setPickupFor(pickupFor?.sessionId === binding.sessionId ? null : binding) }, t('Pick up locally')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: unbind(binding) }, t('Unbind')))))
  return h('section', { className: 'bt-set-section' },
    h('div', { className: 'bt-la-sec-head' },
      h('h3', null, t('Devin Cloud Free mode')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: load }, t('Refresh'))),
    h('div', { className: 'bt-set-card' },
      h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' },
        t('Bind a Bot to an existing Devin Cloud session marked Free (powered by SWE-2). DS Bot refuses unbound or non-Free sessions so an implicit cloud session cannot accidentally use credits. Picking up locally leaves the Free cloud lane; local Devin then uses the local CLI\'s own model access and cost rules.'))),
      view === null ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading cloud sessions…'))) : null,
      view !== null ? h('div', { className: 'bt-set-form-row', style: { padding: '0 14px 12px' } },
        h('label', { className: 'bt-set-field' },
          h('span', null, t('Bot')),
          h('select', { className: 'bt-input', value: target, onChange: event => setTarget(event.target.value) },
            (view.targets ?? []).map(item => h('option', { key: item.botId, value: item.botId }, item.name)))),
        h('label', { className: 'bt-set-field' },
          h('span', null, t('Free cloud session')),
          h('select', { className: 'bt-input', value: cloudSession, onChange: event => setCloudSession(event.target.value) },
            freeSessions.length === 0 ? h('option', { value: '' }, t('No Free-mode sessions found')) : null,
            freeSessions.map(session => h('option', { key: session.sessionId, value: session.sessionId }, `${session.title || session.sessionId} · Free`)))),
        h('div', { className: 'bt-set-actions' },
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || target === '' || cloudSession === '', onClick: bind }, busy ? t('Binding…') : t('Bind Free session')))) : null,
      error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
      pickupDone !== null ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' },
        t('Pickup ready on branch {branch}. The next message to the Bot starts local Devin in {workDir}.', { branch: pickupDone.branch ?? '', workDir: pickupDone.workDir ?? '' }))) : null,
      pickupFor !== null ? h('div', { className: 'bt-set-form-row', style: { padding: '0 14px 12px' } },
        h('label', { className: 'bt-set-field' },
          h('span', null, t('PR URL or branch')),
          h('input', { className: 'bt-input bt-la-code-input', value: pickupRef, spellCheck: false, placeholder: 'https://github.com/owner/repo/pull/123 or feature/branch', onChange: event => setPickupRef(event.target.value) })),
        h('label', { className: 'bt-set-field' },
          h('span', null, t('Local repository folder')),
          h('input', { className: 'bt-input bt-la-code-input', value: pickupRepo, spellCheck: false, placeholder: t('Uses the Bot working folder when empty'), onChange: event => setPickupRepo(event.target.value) })),
        h('label', { className: 'bt-set-field' },
          h('span', null, t('Pickup note')),
          h('input', { className: 'bt-input', value: pickupNote, onChange: event => setPickupNote(event.target.value) })),
        h('span', { className: 'bt-set-hint' }, t('Leave empty to ask the cloud session to commit and push its work first.')),
        h('div', { className: 'bt-set-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setPickupFor(null) }, t('Cancel')),
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: pickupBusy, onClick: pickup }, pickupBusy ? t('Picking up…') : t('Pick up locally')))) : null,
      bindingRows))
}

export function LocalAgentsPage({ run, Row }) {
  const [view, setView] = useState(null)
  const [editing, setEditing] = useState(null) // 'new' | agent.id
  const [armedRemove, setArmedRemove] = useState(null)
  // run() reports a failure and resolves to whether it worked, so the page's
  // data is taken from the call itself.
  const load = endpoint => run(call(endpoint).then(setView))
  const refresh = () => load('local-agent-refresh')
  useEffect(() => { void load('local-agents') }, [])
  if (view === null) return null
  if (view.available === false) return h('p', { className: 'bt-set-hint' }, t('This DSH cannot register local agent routes.'))
  const hasDevinCloud = view.detected.some(agent => agent.route === 'local-devin-cloud')
  return [
    h('section', { key: 'found', className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Detected agents')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: refresh }, t('Refresh'))),
      h('div', { className: 'bt-set-card' },
        view.detected.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No agent CLIs found'))) : null,
        view.detected.map(agent => h(AgentSignInRow, { key: agent.route, agent, Row })))),
    hasDevinCloud ? h(DevinCloudBindingPanel, { key: 'devin-cloud-bind', run }) : null,
    h('section', { key: 'custom', className: 'bt-set-section' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Custom agents')),
        editing === 'new' ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'aria-label': t('Add agent'), 'data-tour': 'la-add', onClick: () => { setArmedRemove(null); setEditing('new') } }, h(PlusIcon), t('Add agent'))),
      h('div', { className: 'bt-set-card' },
        view.custom.length === 0 && editing !== 'new'
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('ACP-compatible agents, added by command.')))
          : null,
        view.custom.map(agent => (editing === agent.id
          ? h(AgentForm, { key: agent.id, initial: agent, close: () => setEditing(null), submit: payload => call('local-agent-update', { id: agent.id, ...payload }).then(() => load('local-agents')) })
          : h('div', { key: agent.id, className: 'bt-set-row bt-la-row' },
            h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
            h('div', { className: 'bt-set-copy bt-la-copy' },
              h('span', { className: 'bt-la-head' }, h('span', { className: 'bt-la-name' }, agent.name)),
              h('span', { className: 'bt-la-path' }, [agent.command, ...(agent.args ?? [])].join(' '))),
            h('div', { className: 'bt-set-control bt-la-actions' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setArmedRemove(null); setEditing(agent.id) } }, t('Edit')),
              h('button', {
                type: 'button',
                className: armedRemove === agent.id ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
                'aria-label': armedRemove === agent.id ? t('Click again to remove') : t('Remove'),
                onClick: () => {
                  if (armedRemove !== agent.id) { setArmedRemove(agent.id); return }
                  setArmedRemove(null)
                  void run(call('local-agent-remove', { id: agent.id })).then(() => load('local-agents'))
                },
                onBlur: () => { if (armedRemove === agent.id) setArmedRemove(null) },
              }, armedRemove === agent.id ? t('Remove?') : h(TrashIcon)))))),
        editing === 'new'
          ? h(AgentForm, { key: 'new', close: () => setEditing(null), submit: payload => call('local-agent-add', payload).then(() => load('local-agents')) })
          : null)),
  ]
}
