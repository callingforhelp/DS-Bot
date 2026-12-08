// but writes the branch. land signs the merge. The GitButler plugin refuses
// the same but commands. This module cannot import that plugin.

const BLOCKED_BUT = new Set(['push', 'pull', 'pr', 'pull-request', 'merge', 'undo'])

export function assertButCommand(args) {
  if (!Array.isArray(args) || args.length === 0 || typeof args[0] !== 'string') {
    return { ok: false, code: 'BAD_ARG', detail: 'but needs a command.' }
  }
  const command = args[0]
  const restore = command === 'oplog' && args[1] === 'restore'
  if (BLOCKED_BUT.has(command) || restore) {
    return {
      ok: false,
      code: 'LAND_GATE',
      detail: 'but cannot push, pull, open a pull request, merge, undo, or restore. land merge is the signed path. Only the lead runs it, and only after the user approves.',
    }
  }
  return { ok: true }
}

export function landOnto(repo = {}) {
  const hay = `${repo.path || ''}\n${repo.remote || ''}`
  if (/(?:^|\/)ds-bot-dev(?:\/|$)/.test(hay) || /[/:]DS-Bot(?:\.git)?(?:\s|$)/i.test(hay)) {
    return 'dev'
  }
  return 'main'
}

export function landReady({ applied = 0, dirty = false } = {}) {
  if (dirty) {
    return { ok: false, code: 'DIRTY', detail: 'Commit the applied lane before land merge. land refuses a dirty tree.' }
  }
  if (applied !== 1) {
    return {
      ok: false,
      code: applied > 1 ? 'STACKED' : 'NO_LANE',
      detail: applied > 1
        ? 'Unapply every lane except the one being landed. A second applied lane moves HEAD to gitbutler/workspace.'
        : 'Apply the one branch that should land.',
    }
  }
  return { ok: true }
}

export function landCommand(repo, branch) {
  const onto = landOnto(repo)
  return `land merge ${branch} --onto ${onto} --json`
}

const DEV_SAMPLE = { path: '/repo/ds-bot-dev/src' }
const MAIN_SAMPLE = { path: '/repo/other' }

export const GIT_RULE = `- Git: one owner writes one applied GitButler lane and commits it clean. but must not push, pull, open a pull request, merge, undo, or restore. This product uses \`${landCommand(DEV_SAMPLE, '<branch>')}\`. CAD and other repos use \`${landCommand(MAIN_SAMPLE, '<branch>')}\`. Scratch work does not land until the user asks. Only the lead runs land merge, and only after the user approves. Fix a refusal on the branch and run the same land merge again. The approved push is git push --atomic of the signed result plus refs/land/attestations. Do not call land from Runs, the swarm picker, or Chief.`
