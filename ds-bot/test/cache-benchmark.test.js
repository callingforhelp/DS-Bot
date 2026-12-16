import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  SCENARIOS,
  addUsage,
  benchmarkWorkload,
  emptyUsage,
  loadTarget,
  renderMarkdown,
  runDirectBenchmark,
  runCodexBenchmark,
  usageSummary,
} from '../dev/cache-benchmark.mjs'

test('cache benchmark workload is deterministic, large enough, and isolated by seed', () => {
  const one = benchmarkWorkload('seed-a', 1200)
  const again = benchmarkWorkload('seed-a', 1200)
  const other = benchmarkWorkload('seed-b', 1200)
  assert.equal(one.document, again.document)
  assert.notEqual(one.document, other.document)
  assert.ok(one.approximateTokens >= 1200)
  assert.ok(one.firstPrompt.includes(one.document))
  assert.ok(one.firstPrompt.includes('Question one'))
  assert.ok(one.followupPrompt.includes('Question two'))
})

test('cache benchmark usage accounting keeps cached and uncached input disjoint', () => {
  const total = emptyUsage()
  addUsage(total, { inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 5, outputTokens: 4, reasoningTokens: 2 })
  addUsage(total, { inputTokens: 3, cacheReadTokens: 7, outputTokens: 1 })
  const summary = usageSummary(total)
  assert.equal(summary.inputTokens, 13)
  assert.equal(summary.cacheReadTokens, 97)
  assert.equal(summary.cacheWriteTokens, 5)
  assert.equal(summary.outputTokens, 5)
  assert.equal(summary.billedInputTokens, 115)
  assert.equal(summary.uncachedInputTokens, 13)
  assert.ok(summary.cacheHitRate > 0.84 && summary.cacheHitRate < 0.85)
})

test('cache benchmark markdown names every measured scenario and never invents missing data', () => {
  const report = {
    scenarios: {
      codex: {
        fresh: { label: 'first turn', billedInputTokens: 10, uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, cacheHitRate: 0 },
      },
      direct: { skipped: true, reason: 'OPENAI_API_KEY is not set' },
    },
  }
  const markdown = renderMarkdown(report)
  assert.match(markdown, /codex-fresh/)
  assert.doesNotMatch(markdown, /codex-continued \| second turn/)
  assert.match(markdown, /direct: skipped — OPENAI_API_KEY is not set/)
  assert.ok(SCENARIOS.includes('direct-forked'))
})

function responsesSse(cachedTokens) {
  const item = {
    type: 'message',
    id: 'msg_cache_bench',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text: '42', annotations: [] }],
  }
  const completed = {
    type: 'response.completed',
    response: {
      id: 'resp_cache_bench',
      status: 'completed',
      output: [item],
      usage: {
        input_tokens: 1200,
        input_tokens_details: { cached_tokens: cachedTokens },
        output_tokens: 3,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 1203,
      },
    },
  }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: '42' },
    { type: 'response.output_item.done', output_index: 0, item },
    completed,
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
}


test('Codex cache benchmark runs offline against a fake app-server protocol peer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cachebench-codex-'))
  const fake = join(dir, 'codex-fake')
  writeFileSync(fake, `#!/usr/bin/env node
let buffer=''
let turn=0
let resumed=false
const total={inputTokens:0,outputTokens:0,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0}
const write=value=>process.stdout.write(JSON.stringify(value)+'\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{
 buffer+=chunk
 for(;;){
  const at=buffer.indexOf('\\n')
  if(at<0)break
  const line=buffer.slice(0,at); buffer=buffer.slice(at+1)
  if(!line.trim())continue
  const message=JSON.parse(line)
  if(message.id===undefined)continue
  const reply=result=>write({jsonrpc:'2.0',id:message.id,result})
  if(message.method==='initialize')reply({})
  else if(message.method==='thread/start')reply({thread:{id:'thread-fake'}})
  else if(message.method==='thread/resume'){resumed=true;reply({})}
  else if(message.method==='turn/start'){
   turn+=1
   const turnId='turn-'+turn
   reply({turn:{id:turnId}})
   const warm=resumed||turn>1
   const last={totalTokens:warm?2300:1200,inputTokens:warm?1100:1200,outputTokens:3,cachedInputTokens:warm?1000:0,cacheWriteInputTokens:0,reasoningOutputTokens:0}
   total.inputTokens+=last.inputTokens
   total.outputTokens+=last.outputTokens
   total.cachedInputTokens+=last.cachedInputTokens
   setTimeout(()=>{
    write({jsonrpc:'2.0',method:'thread/tokenUsage/updated',params:{threadId:message.params.threadId,turnId,tokenUsage:{last,total},modelContextWindow:272000}})
    write({jsonrpc:'2.0',method:'turn/completed',params:{threadId:message.params.threadId,turn:{id:turnId,status:'completed'}}})
   },1)
  } else reply({})
 }
})
`)
  chmodSync(fake, 0o755)
  const modules = await loadTarget(resolve('..'))
  const result = await runCodexBenchmark(modules, {
    scenarios: ['codex-fresh', 'codex-continued', 'codex-resumed'],
    codexCommand: fake,
    codexModel: 'fake-codex-model',
    effort: 'low',
    prefixTokens: 1200,
    workdir: dir,
  })
  assert.equal(result.fresh.inputTokens, 1200)
  assert.equal(result.fresh.cacheReadTokens, 0)
  assert.equal(result.continued.inputTokens, 100)
  assert.equal(result.continued.cacheReadTokens, 1000)
  assert.equal(result.resumed.resumed.inputTokens, 100)
  assert.equal(result.resumed.resumed.cacheReadTokens, 1000)
})

test('direct cache benchmark runs offline through the real DSH serializer', async t => {
  const requests = []
  const seenCacheKeys = new Set()
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const key = body.prompt_cache_key ?? ''
    const cached = seenCacheKeys.has(key) ? 1000 : 0
    seenCacheKeys.add(key)
    requests.push({ key, body })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(responsesSse(cached))
  })
  await new Promise(resolveServer => server.listen(0, '127.0.0.1', resolveServer))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolveServer => server.close(resolveServer))
  })

  process.env.DSB_CACHE_BENCH_KEY = 'offline-test-key'
  t.after(() => { delete process.env.DSB_CACHE_BENCH_KEY })
  const modules = await loadTarget(resolve('..'))
  const result = await runDirectBenchmark(modules, {
    scenarios: ['direct-metered', 'direct-forked'],
    apiKeyEnv: 'DSB_CACHE_BENCH_KEY',
    api: 'openai-responses',
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    directModel: 'cache-bench-model',
    effort: undefined,
    prefixTokens: 1200,
  })

  assert.equal(result.skipped, false)
  assert.equal(result.behavior, 'separate-cache-key-hook')
  assert.equal(requests.length, 4)
  assert.ok(requests.every(request => request.body.model === 'cache-bench-model'))
  assert.ok(requests.every(request => typeof request.key === 'string' && request.key.length > 0))
  assert.equal(result.metered.cold.cacheReadTokens, 0)
  assert.equal(result.metered.continued.cacheReadTokens, 1000)
  assert.equal(result.forked.parent.cacheReadTokens, 0)
  // A non-production base URL intentionally fails closed: the child keeps its own
  // key here. Production api.openai.com affinity is covered by the integrated
  // serializer tests in bot-tasks.test.js.
  assert.equal(result.forked.forked.cacheReadTokens, 0)
  assert.notEqual(requests[3].key, requests[2].key)
  assert.equal(result.metered.wire.first.promptCacheKey, requests[0].key)
  assert.equal(result.metered.wire.second.promptCacheKey, requests[1].key)
  assert.equal(result.forked.wire.second.promptCacheKey, requests[3].key)
  assert.ok(result.metered.wire.firstDivergence.commonPrefixBytes > 1000)
  assert.equal(result.metered.wire.firstDivergence.firstDifferenceChar > 0, true)
  assert.equal(result.metered.wire.first.affinityHeaders.authorization, undefined)
  assert.ok(!JSON.stringify(result).includes('offline-test-key'))
})

test('direct cache benchmark skips cleanly without the named credential', async () => {
  const modules = await loadTarget(resolve('..'))
  const result = await runDirectBenchmark(modules, {
    scenarios: ['direct-metered'],
    apiKeyEnv: 'DSB_CACHE_BENCH_KEY_DEFINITELY_MISSING',
    api: 'openai-responses',
    baseURL: 'http://127.0.0.1:1/v1',
    directModel: 'cache-bench-model',
    effort: 'low',
    prefixTokens: 1200,
  })
  assert.deepEqual(result, { skipped: true, reason: 'DSB_CACHE_BENCH_KEY_DEFINITELY_MISSING is not set' })
})
