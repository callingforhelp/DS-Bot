import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { install } from '../src/host/local-agents/index.js'
import { buildDevinCloudPickupPrompt, cleanPickupBranch, inferPickupPr, parseCloudHandoffMarkers, parseGitHubPrRef, prepareLocalDevinPickup } from '../src/host/local-agents/devin-cloud-pickup.js'
import { fakeContext } from './fake-ctx.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

test('GitHub pull request refs parse only canonical pull URLs', () => {
  assert.deepEqual(parseGitHubPrRef('https://github.com/acme/widgets/pull/123'), {
    owner: 'acme', repo: 'widgets', number: 123, url: 'https://github.com/acme/widgets/pull/123',
  })
  assert.equal(parseGitHubPrRef('https://github.com/acme/widgets/issues/123'), null)
  assert.equal(parseGitHubPrRef('https://example.com/acme/widgets/pull/123'), null)
  assert.equal(parseGitHubPrRef('feature/cloud-work'), null)
})

test('pickup branch validation rejects refs that could become options or are invalid', () => {
  assert.equal(cleanPickupBranch('feature/cloud-work'), 'feature/cloud-work')
  assert.throws(() => cleanPickupBranch('--upload-pack=x'), /valid git branch/)
  assert.throws(() => cleanPickupBranch('bad branch'), /valid git branch/)
  assert.throws(() => cleanPickupBranch('bad..branch'), /valid git branch/)
})

test('pickup PR inference reads the head branch through gh', async () => {
  const calls = []
  const pr = await inferPickupPr('https://github.com/acme/widgets/pull/123', {
    cwd: '/repo',
    ghRunner: async args => {
      calls.push(args)
      return { exitCode: 0, stdout: JSON.stringify({ url: 'https://github.com/acme/widgets/pull/123', title: 'Cloud work', headRefName: 'feature/cloud-work' }), stderr: '' }
    },
  })
  assert.equal(pr.branch, 'feature/cloud-work')
  assert.equal(pr.title, 'Cloud work')
  assert.deepEqual(calls[0].slice(0, 3), ['pr', 'view', 'https://github.com/acme/widgets/pull/123'])
})

test('local pickup preparation refuses a dirty worktree before checkout', async () => {
  const calls = []
  await assert.rejects(prepareLocalDevinPickup({
    workDir: '/repo', branch: 'feature/cloud',
    gitRunner: async args => {
      calls.push(args)
      const key = args.join(' ')
      if (key === 'rev-parse --is-inside-work-tree') return { exitCode: 0, stdout: 'true\n', stderr: '' }
      if (key === 'rev-parse --show-toplevel') return { exitCode: 0, stdout: '/repo\n', stderr: '' }
      if (key === 'check-ref-format --branch feature/cloud') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'status --porcelain') return { exitCode: 0, stdout: ' M file.js\n', stderr: '' }
      throw new Error(`unexpected ${key}`)
    },
  }), /uncommitted or untracked/)
  assert.equal(calls.some(args => args[0] === 'checkout'), false)
})

test('local pickup preparation creates a tracking branch from a fetched remote', async () => {
  const checkouts = []
  const result = await prepareLocalDevinPickup({
    workDir: '/repo', branch: 'feature/cloud',
    gitRunner: async args => {
      const key = args.join(' ')
      if (key === 'rev-parse --is-inside-work-tree') return { exitCode: 0, stdout: 'true\n', stderr: '' }
      if (key === 'rev-parse --show-toplevel') return { exitCode: 0, stdout: '/repo\n', stderr: '' }
      if (key === 'check-ref-format --branch feature/cloud') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'status --porcelain') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'remote') return { exitCode: 0, stdout: 'origin\nfork\n', stderr: '' }
      if (args[0] === 'fetch') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'rev-parse --abbrev-ref HEAD') return { exitCode: 0, stdout: 'main\n', stderr: '' }
      if (key === 'rev-parse --verify refs/heads/feature/cloud') return { exitCode: 1, stdout: '', stderr: '' }
      if (key === 'rev-parse --verify refs/remotes/fork/feature/cloud') return { exitCode: 0, stdout: 'abc123\n', stderr: '' }
      if (args[0] === 'checkout') { checkouts.push(args); return { exitCode: 0, stdout: '', stderr: '' } }
      if (key === 'rev-parse --verify HEAD') return { exitCode: 0, stdout: 'abc123\n', stderr: '' }
      if (key === 'rev-parse --verify fork/feature/cloud') return { exitCode: 0, stdout: 'abc123\n', stderr: '' }
      if (key === 'rev-parse --short HEAD') return { exitCode: 0, stdout: 'abc123\n', stderr: '' }
      throw new Error(`unexpected ${key}`)
    },
  })
  assert.equal(result.workDir, '/repo')
  assert.equal(result.branchSource, 'fork/feature/cloud')
  assert.deepEqual(checkouts[0], ['checkout', '--track', '-b', 'feature/cloud', 'fork/feature/cloud'])
})

test('local pickup preparation refuses a diverged local branch rather than overwriting it', async () => {
  await assert.rejects(prepareLocalDevinPickup({
    workDir: '/repo', branch: 'feature/cloud',
    gitRunner: async args => {
      const key = args.join(' ')
      if (key === 'rev-parse --is-inside-work-tree') return { exitCode: 0, stdout: 'true\n', stderr: '' }
      if (key === 'rev-parse --show-toplevel') return { exitCode: 0, stdout: '/repo\n', stderr: '' }
      if (key === 'check-ref-format --branch feature/cloud') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'status --porcelain') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'remote') return { exitCode: 0, stdout: 'fork\n', stderr: '' }
      if (args[0] === 'fetch') return { exitCode: 0, stdout: '', stderr: '' }
      if (key === 'rev-parse --abbrev-ref HEAD') return { exitCode: 0, stdout: 'feature/cloud\n', stderr: '' }
      if (key === 'rev-parse --verify refs/heads/feature/cloud') return { exitCode: 0, stdout: 'local\n', stderr: '' }
      if (key === 'rev-parse --verify refs/remotes/fork/feature/cloud') return { exitCode: 0, stdout: 'remote\n', stderr: '' }
      if (key === 'rev-parse --verify HEAD') return { exitCode: 0, stdout: 'local\n', stderr: '' }
      if (key === 'rev-parse --verify fork/feature/cloud') return { exitCode: 0, stdout: 'remote\n', stderr: '' }
      if (key === 'merge-base --is-ancestor HEAD fork/feature/cloud') return { exitCode: 1, stdout: '', stderr: '' }
      throw new Error(`unexpected ${key}`)
    },
  }), /diverged/)
})

test('the pickup prompt carries the cloud source, branch and safety instructions', () => {
  const prompt = buildDevinCloudPickupPrompt({
    cloudSessionId: 'devin-b89987f3ff9b4b38aacb7ee90b8326fe',
    cloudSessionUrl: 'https://app.devin.ai/sessions/b89987f3ff9b4b38aacb7ee90b8326fe',
    cloudSessionTitle: 'Cloud work',
    branch: 'feature/cloud',
    prUrl: 'https://github.com/acme/widgets/pull/123',
    note: 'continue carefully',
  })
  assert.match(prompt, /handed back from Devin Cloud/)
  assert.match(prompt, /feature\/cloud/)
  assert.match(prompt, /pull\/123/)
  assert.match(prompt, /inspect the current git status and diff/)
})


test('cloud handoff markers parse the machine-readable completion contract', () => {
  assert.deepEqual(parseCloudHandoffMarkers('worked\nDSBOT_HANDOFF_BRANCH=wip/handoff-1\nDSBOT_HANDOFF_COMMIT=abc123\nDSBOT_HANDOFF_PR=none\nDSBOT_HANDOFF_STATUS=ready'), {
    branch: 'wip/handoff-1', commit: 'abc123', pr: null, status: 'ready',
  })
})

test('cloud pickup endpoint rebinds the session to local Devin and preserves handoff metadata', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-pickup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git(['init', '-b', 'main'])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial'], { cwd: dir })
  git(['checkout', '-b', 'feature/cloud'])
  git(['checkout', 'main'])

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  const rt = {
    ctx,
    state: {
      bots: { b1: { id: 'b1', name: 'Kai', sessionId: 's1', model: 'local-devin-cloud/default', workDir: dir } },
      localAgents: { custom: [], sessions: { s1: {
        route: 'local-devin-cloud', cliSessionId: 'devin-b89987f3ff9b4b38aacb7ee90b8326fe', cloudSessionUrl: 'https://app.devin.ai/sessions/b89987f3ff9b4b38aacb7ee90b8326fe', cloudSessionTitle: 'Cloud work', cloudCostMode: 'free',
      } } },
    },
    warn: () => {}, save: async () => {}, load: async () => {},
    botOf: id => rt.state.bots[id],
    resolveModel: async ref => ref,
    updateBot: async (id, patch) => { rt.updateBot.last = { id, patch }; return rt.state.bots[id] },
  }
  install(rt)
  const result = await rt.localAgentsEndpoint('local-agent-cloud-pickup-local', { botId: 'b1', ref: 'feature/cloud' })
  assert.equal(result.ok, true)
  assert.equal(result.pickup.branch, 'feature/cloud')
  const record = rt.state.localAgents.sessions.s1
  assert.equal(record.route, 'local-devin-cli')
  assert.equal(record.cliSessionId, undefined)
  assert.equal(record.cwd, result.pickup.workDir)
  assert.equal(record.cloudPickup.pending, true)
  assert.equal(record.cloudPickup.cloudSessionId, 'devin-b89987f3ff9b4b38aacb7ee90b8326fe')
  assert.match(record.cloudPickup.prompt, /handed back from Devin Cloud/)
  assert.equal(rt.updateBot.last.patch.model, 'local-devin-cli/default')
  assert.equal(rt.updateBot.last.patch.changeEngine, true)
})

test('cloud pickup endpoint refuses a missing binding before touching git', async (t) => {
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  const rt = {
    ctx,
    state: { bots: { b1: { id: 'b1', name: 'Kai', sessionId: 's1' } }, localAgents: { custom: [], sessions: {} } },
    warn: () => {}, save: async () => {}, load: async () => {},
    botOf: id => rt.state.bots[id],
  }
  install(rt)
  await assert.rejects(rt.localAgentsEndpoint('local-agent-cloud-pickup-local', { botId: 'b1', ref: 'feature/cloud' }), /not bound to a Devin Cloud session/)
})

test('local-agent records preserve cloud pickup and binding metadata', () => {
  const adapter = new LocalAgentAdapter({ customAgents: () => [] })
  const cloudPickup = { pending: true, prompt: 'handoff', cloudSessionId: 'devin-b89987f3ff9b4b38aacb7ee90b8326fe' }
  const record = adapter.recordOf({
    route: 'local-devin-cli', cliSessionId: undefined, cwd: '/repo', handed: undefined, promptHash: undefined,
    model: 'default', cloudPickup, cloudSessionUrl: 'https://app.devin.ai/sessions/b89987f3ff9b4b38aacb7ee90b8326fe', cloudSessionTitle: 'Cloud work', cloudCostMode: 'free', cloudFreeValidatedAt: '2026-12-07T00:00:00Z', compactions: 0,
  })
  assert.deepEqual(record.cloudPickup, cloudPickup)
  assert.equal(record.cloudCostMode, 'free')
  assert.equal(record.cloudSessionTitle, 'Cloud work')
})

test('cloud pickup can first ask the bound cloud session to commit and push its work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-pickup-auto-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git(['init', '-b', 'main'])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial'], { cwd: dir })
  git(['checkout', '-b', 'wip/handoff-test'])
  git(['checkout', 'main'])

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  const rt = {
    ctx,
    state: {
      bots: { b1: { id: 'b1', name: 'Kai', sessionId: 's1', model: 'local-devin-cloud/default', workDir: dir } },
      localAgents: { custom: [], sessions: { s1: {
        route: 'local-devin-cloud', cliSessionId: 'devin-b89987f3ff9b4b38aacb7ee90b8326fe', cloudSessionUrl: 'https://app.devin.ai/sessions/b89987f3ff9b4b38aacb7ee90b8326fe', cloudSessionTitle: 'Cloud work', cloudCostMode: 'free',
      } } },
    },
    warn: () => {}, save: async () => {}, load: async () => {},
    botOf: id => rt.state.bots[id],
    resolveModel: async ref => ref,
    updateBot: async id => rt.state.bots[id],
  }
  const prompts = []
  t.mock.method(LocalAgentAdapter.prototype, 'promptBoundSession', async (sessionId, prompt) => {
    prompts.push({ sessionId, prompt })
    return { text: 'done\nDSBOT_HANDOFF_BRANCH=wip/handoff-test\nDSBOT_HANDOFF_COMMIT=abc123\nDSBOT_HANDOFF_PR=none\nDSBOT_HANDOFF_STATUS=ready' }
  })
  install(rt)
  const result = await rt.localAgentsEndpoint('local-agent-cloud-pickup-local', { botId: 'b1', ref: '' })
  assert.equal(result.ok, true)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].prompt, /Never force-push, reset, rebase, delete branches/)
  assert.match(prompts[0].prompt, /DSBOT_HANDOFF_BRANCH/)
  assert.equal(result.preparation.branch, 'wip/handoff-test')
  assert.equal(rt.state.localAgents.sessions.s1.cloudPickup.preparation.commit, 'abc123')
  assert.match(rt.state.localAgents.sessions.s1.cloudPickup.prompt, /Cloud handoff commit: abc123/)
})

test('automatic cloud preparation fails closed when the cloud session reports blocked', async (t) => {
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  const rt = {
    ctx,
    state: {
      bots: { b1: { id: 'b1', name: 'Kai', sessionId: 's1' } },
      localAgents: { custom: [], sessions: { s1: { route: 'local-devin-cloud', cliSessionId: 'devin-b89987f3ff9b4b38aacb7ee90b8326fe' } } },
    },
    warn: () => {}, save: async () => {}, load: async () => {}, botOf: id => rt.state.bots[id],
  }
  t.mock.method(LocalAgentAdapter.prototype, 'promptBoundSession', async () => ({ text: 'DSBOT_HANDOFF_STATUS=blocked\nDSBOT_HANDOFF_BRANCH=\nDSBOT_HANDOFF_PR=none' }))
  install(rt)
  await assert.rejects(rt.localAgentsEndpoint('local-agent-cloud-pickup-local', { botId: 'b1', ref: '' }), /did not produce a safe handoff branch/)
})
