import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const primitives = `import React from 'react';
export const MarkdownText = ({text}) => React.createElement('div', null, text);
export const FishLogo = () => null, writeClipboard = () => {}, IconAgentPresetOutlineMedium = () => null,
IconArchiveOutlineMedium = () => null, IconPersonalizationOutlineMedium = () => null, IconSettingsOutlineMedium = () => null,
IconUserOutlineMedium = () => null, IconDownloadOutlineRegular = () => null, IconLoadingOutlineRegular = () => null,
RiskConfirmation = () => null, Button = () => null, ConnectionIndicator = () => null, Modal = () => null, Tooltip = () => null,
FileTypeIcon = () => null, JsonBlock = () => null, fileExtension = () => '', fileSizeText = () => '', projectUserText = () => '';
`
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {TaskReaderView, TASKS_CSS} from './src/client/bot-tasks.js';
      let root;
      window.calls = [];
      window.readMode = 'ready';
      window.failAcks = 0;
      window.currentPage = {resultNotice:'notice', resultEmpty:false, resultIndex:0, items:[{kind:'bot', text:'The matching result'}], cursor:null};
      window.renderReader = (options = {}) => {
        if (root) root.unmount();
        root = createRoot(document.getElementById('root'));
        const actions = {
          readTask: () => window.readMode === 'fail' ? Promise.reject(new Error('load failed'))
            : window.readMode === 'pending' ? new Promise((resolve, reject) => { window.finishRead = resolve; window.rejectRead = reject })
            : Promise.resolve(window.currentPage),
          openedTask: (...args) => { window.calls.push(args); if (window.failAcks-- > 0) return Promise.reject(new Error('save failed')); return Promise.resolve(true) },
        };
        root.render(React.createElement(TaskReaderView, {bot:{id:'a'}, task:{id:'k1', title:'Draft', status:'completed', resultUnread:true, resultNotice:'notice', summary:options.summary}, actions, visible:options.visible !== false, roomId:options.roomId}));
      };
      window.closeReader = () => { root?.unmount(); root = null };
      document.head.appendChild(Object.assign(document.createElement('style'), {textContent:TASKS_CSS}));`,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  plugins: [{ name: 'test-primitives', setup(build) {
    build.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'mock', namespace: 'test-primitives' }))
    build.onLoad({ filter: /.*/, namespace: 'test-primitives' }, () => ({ contents: primitives, loader: 'js', resolveDir: fileURLToPath(new URL('../..', import.meta.url)) }))
  } }],
})

async function newPage(t) {
  let browser
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : { channel: 'chrome' }) })
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chrome or Chromium is required'); return undefined }
    throw error
  }
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  await page.setContent('<div id="root" style="height:220px;width:300px"></div>')
  await page.addScriptTag({ content: outputFiles[0].text })
  return page
}

test('the rendered matching task result must be visible before acknowledgement', async (t) => {
  const page = await newPage(t)
  if (!page) return
  await page.evaluate(() => { window.readMode = 'pending'; window.renderReader() })
  await page.waitForFunction(() => typeof window.finishRead === 'function')
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.evaluate(() => window.finishRead(window.currentPage))
  await page.getByText('The matching result').waitFor()
  await page.waitForFunction(() => window.calls.length === 1)
  assert.deepEqual(await page.evaluate(() => window.calls[0]), ['a', 'k1', undefined, 'notice'])
})

test('failed, stale, hidden, and closed readers do not acknowledge', async (t) => {
  const page = await newPage(t)
  if (!page) return
  await page.evaluate(() => { window.readMode = 'fail'; window.renderReader() })
  await page.getByRole('alert').waitFor()
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.evaluate(() => { window.readMode = 'ready'; window.currentPage.resultNotice = 'other'; window.renderReader() })
  await page.getByText('The matching result').waitFor()
  await page.waitForTimeout(150)
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.evaluate(() => { window.currentPage.resultNotice = 'notice'; window.currentPage.resultIndex = -1; window.renderReader() })
  await page.getByText('The matching result').waitFor()
  await page.waitForTimeout(150)
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.evaluate(() => { window.currentPage.resultIndex = 0; window.renderReader({visible:false}) })
  await page.getByText('The matching result').waitFor()
  await page.waitForTimeout(150)
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.evaluate(() => { window.finishRead = undefined; window.readMode = 'pending'; window.renderReader() })
  await page.waitForFunction(() => typeof window.finishRead === 'function')
  await page.evaluate(() => { window.closeReader(); window.finishRead(window.currentPage) })
  await page.waitForTimeout(150)
  assert.equal(await page.evaluate(() => window.calls.length), 0)
})

test('a result covered by another surface is not acknowledged', async (t) => {
  const page = await newPage(t)
  if (!page) return
  await page.evaluate(() => {
    const cover = document.createElement('div')
    cover.id = 'cover'
    Object.assign(cover.style, { position:'fixed', inset:'0', zIndex:'9999', background:'white' })
    document.body.appendChild(cover)
    window.renderReader()
  })
  await page.getByText('The matching result').waitFor({ state: 'attached' })
  await page.waitForTimeout(200)
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.evaluate(() => { document.getElementById('cover').remove() })
  await page.waitForFunction(() => window.calls.length === 1)
})

test('an offscreen result stays unread until scrolled into view, and a failed save retries', async (t) => {
  const page = await newPage(t)
  if (!page) return
  await page.evaluate(() => {
    window.failAcks = 1
    window.currentPage.items = [{kind:'user', text:'Earlier line\n'.repeat(200)}, {kind:'bot', text:'The matching result'}]
    window.currentPage.resultIndex = 1
    window.renderReader()
  })
  await page.getByText('The matching result').waitFor({ state: 'attached' })
  await page.waitForTimeout(150)
  assert.equal(await page.evaluate(() => window.calls.length), 0)
  await page.locator('.bt-tread-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
  await page.waitForFunction(() => window.calls.length === 2, null, { timeout: 6000 })
  assert.deepEqual(await page.evaluate(() => window.calls.map(call => call[3])), ['notice', 'notice'])
})

test('a completed empty result is acknowledged only after its placeholder is visible', async (t) => {
  const page = await newPage(t)
  if (!page) return
  await page.evaluate(() => { window.currentPage = {resultNotice:'notice', resultEmpty:true, items:[], cursor:null}; window.renderReader() })
  await page.getByText('No reply text').waitFor()
  await page.waitForFunction(() => window.calls.length === 1)
  await page.evaluate(() => {
    window.calls = []
    window.currentPage = {resultNotice:'notice', resultNoReply:true, resultEmpty:false, items:[], cursor:null}
    window.renderReader({summary:'Cut off before it wrote anything'})
  })
  await page.getByText('Cut off before it wrote anything').first().waitFor()
  await page.waitForFunction(() => window.calls.length === 1)
})
