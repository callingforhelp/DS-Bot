import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const invalid = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })

export async function defaultGitRunner(args, { cwd } = {}) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', args, { cwd, timeout: 20_000 })
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    return {
      exitCode: typeof error?.code === 'number' ? error.code : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    }
  }
}

export async function defaultGhRunner(args, { cwd } = {}) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('gh', args, { cwd, timeout: 30_000 })
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    return {
      exitCode: typeof error?.code === 'number' ? error.code : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    }
  }
}

export function parseGitHubPrRef(input) {
  try {
    const url = new URL(String(input ?? '').trim())
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([0-9]+)\/?$/)
    if (url.hostname !== 'github.com' || match === null) return null
    return { owner: match[1], repo: match[2], number: Number(match[3]), url: `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}` }
  } catch {
    return null
  }
}

export function cleanPickupBranch(input) {
  const branch = String(input ?? '').trim()
  if (branch === '' || branch.length > 180 || branch.startsWith('-') || /[\s~^:?*[\]\\]/.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) {
    throw invalid('Enter a valid git branch name for the cloud pull request')
  }
  return branch
}

export async function inferPickupPr(input, { cwd, ghRunner = defaultGhRunner } = {}) {
  const ref = parseGitHubPrRef(input)
  if (ref === null) return null
  const reply = await ghRunner(['pr', 'view', ref.url, '--json', 'url,title,headRefName'], { cwd })
  if (reply.exitCode !== 0) throw invalid(`gh could not read the pull request: ${reply.stderr || reply.stdout}`)
  let parsed
  try {
    parsed = JSON.parse(reply.stdout)
  } catch {
    throw invalid('gh returned unreadable pull request data')
  }
  if (typeof parsed?.headRefName !== 'string' || parsed.headRefName.trim() === '') throw invalid('The pull request has no head branch name')
  return {
    url: typeof parsed.url === 'string' ? parsed.url : ref.url,
    title: typeof parsed.title === 'string' ? parsed.title : '',
    branch: cleanPickupBranch(parsed.headRefName),
  }
}

async function gitCheck(runner, args, cwd, message) {
  const reply = await runner(args, { cwd })
  if (reply.exitCode !== 0) throw invalid(`${message}: ${reply.stderr || reply.stdout}`)
  return reply.stdout.trim()
}

export async function prepareLocalDevinPickup({ workDir, branch, gitRunner = defaultGitRunner }) {
  if (typeof workDir !== 'string' || workDir.trim() === '') throw invalid('Choose the local repository folder for the pickup')
  branch = cleanPickupBranch(branch)
  const startDir = workDir.trim()
  const inside = await gitRunner(['rev-parse', '--is-inside-work-tree'], { cwd: startDir })
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') throw invalid('That folder is not a git repository')
  const root = await gitCheck(gitRunner, ['rev-parse', '--show-toplevel'], startDir, 'git rev-parse failed')
  await gitCheck(gitRunner, ['check-ref-format', '--branch', branch], root, 'The branch name is not valid')
  const status = await gitCheck(gitRunner, ['status', '--porcelain'], root, 'git status failed')
  if (status !== '') throw invalid('The local repository has uncommitted or untracked changes. Commit, stash, or remove them before picking up the cloud work.')

  const remoteList = await gitCheck(gitRunner, ['remote'], root, 'git remote failed')
  const remotes = remoteList.split('\n').map(name => name.trim()).filter(Boolean)
    .sort((a, b) => (a === 'fork' ? -2 : a === 'origin' ? -1 : 0) - (b === 'fork' ? -2 : b === 'origin' ? -1 : 0))
  const fetchErrors = []
  for (const remote of remotes.slice(0, 8)) {
    const fetched = await gitRunner(['fetch', remote, '--prune'], { cwd: root })
    if (fetched.exitCode !== 0) fetchErrors.push(`${remote}: ${(fetched.stderr || fetched.stdout).trim().slice(0, 240)}`)
  }

  const current = (await gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })).stdout.trim()
  const localExists = (await gitRunner(['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: root })).exitCode === 0
  let remoteBranch = null
  for (const remote of remotes) {
    const ref = `${remote}/${branch}`
    if ((await gitRunner(['rev-parse', '--verify', `refs/remotes/${ref}`], { cwd: root })).exitCode === 0) {
      remoteBranch = { remote, ref }
      break
    }
  }

  let source = 'local'
  if (!localExists) {
    if (remoteBranch === null) {
      const detail = fetchErrors.length > 0 ? ` Fetch errors: ${fetchErrors.join('; ')}` : ''
      throw invalid(`Branch ${branch} was not found locally or on the repository remotes.${detail}`)
    }
    await gitCheck(gitRunner, ['checkout', '--track', '-b', branch, remoteBranch.ref], root, `git checkout of ${branch} failed`)
    source = remoteBranch.ref
  } else if (current !== branch) {
    await gitCheck(gitRunner, ['checkout', branch], root, `git checkout of ${branch} failed`)
  }

  if (remoteBranch !== null) {
    const equal = await gitRunner(['rev-parse', '--verify', 'HEAD'], { cwd: root })
    const remoteSha = (await gitRunner(['rev-parse', '--verify', remoteBranch.ref], { cwd: root })).stdout.trim()
    if (equal.stdout.trim() !== remoteSha) {
      const ancestor = await gitRunner(['merge-base', '--is-ancestor', 'HEAD', remoteBranch.ref], { cwd: root })
      if (ancestor.exitCode !== 0) throw invalid(`Local branch ${branch} has diverged from ${remoteBranch.ref}. Resolve it manually; DS Bot will not overwrite it.`)
      await gitCheck(gitRunner, ['merge', '--ff-only', remoteBranch.ref], root, `fast-forwarding ${branch} failed`)
    }
    source = remoteBranch.ref
  }
  const commit = (await gitRunner(['rev-parse', '--short', 'HEAD'], { cwd: root })).stdout.trim()
  return {
    workDir: root,
    branch,
    commit,
    branchSource: source,
    fetchErrors,
    remotes: remotes.slice(0, 8),
  }
}

export function buildDevinCloudPickupPrompt({ cloudSessionId, cloudSessionUrl, cloudSessionTitle, branch, commit, prUrl, note }) {
  return [
    'You are continuing a task handed back from Devin Cloud to local Devin.',
    '',
    `Cloud session: ${cloudSessionTitle || cloudSessionId}`,
    cloudSessionUrl ? `Cloud session URL: ${cloudSessionUrl}` : null,
    `Local pickup branch: ${branch}`,
    commit ? `Cloud handoff commit: ${commit}` : null,
    prUrl ? `Pull request: ${prUrl}` : null,
    note ? `User pickup note: ${note}` : null,
    '',
    'Treat the cloud session as prior context. Before editing, inspect the current git status and diff so you do not redo completed work or overwrite local changes. Continue the task locally from this branch, keep the user informed, and ask before any destructive or irreversible action.',
  ].filter(line => line !== null).join('\n')
}

export function buildCloudHandoffPreparePrompt({ suggestedBranch }) {
  return [
    'Prepare this cloud session for a controlled handoff to local Devin.',
    '',
    'Do exactly what is needed to preserve the current work in git, no more:',
    '1. Inspect git status, the current branch, remotes, and the current diff.',
    '2. If there is uncommitted task work, commit it. Do not commit secrets, credentials, large generated artifacts, or unrelated files.',
    `3. If the current branch is not suitable for pushing this work, create and use ${suggestedBranch}.`,
    '4. Push the branch to a writable remote. Never force-push, reset, rebase, delete branches, or overwrite existing work.',
    '5. If a pull request already exists for the branch, record its URL. Do not merge anything.',
    '6. If you cannot complete a step safely, stop and report the blocker.',
    '',
    'Your final answer must include these exact marker lines:',
    'DSBOT_HANDOFF_BRANCH=<branch-name>',
    'DSBOT_HANDOFF_COMMIT=<short-or-full-commit-sha>',
    'DSBOT_HANDOFF_PR=<pull-request-url-or-none>',
    'DSBOT_HANDOFF_STATUS=ready',
    '',
    'If blocked, use DSBOT_HANDOFF_STATUS=blocked and explain why.',
  ].join('\n')
}

export function parseCloudHandoffMarkers(text) {
  const values = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^DSBOT_HANDOFF_(BRANCH|COMMIT|PR|STATUS)=(.*)$/)
    if (match !== null) values[match[1].toLowerCase()] = match[2].trim()
  }
  if (values.pr === 'none') values.pr = null
  return values
}
