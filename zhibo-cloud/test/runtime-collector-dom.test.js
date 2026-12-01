import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { observeChatDom } from '../server/runtime/public-web-collector.js'

const executablePath = process.env.LIVECAST_BROWSER_PATH || (existsSync(chromium.executablePath()) ? chromium.executablePath() : null)

test('real browser DOM observer ignores history, emits new comments once, notices detached list', { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: process.env.LIVECAST_BROWSER_SANDBOX !== '0' })
  try {
    const page = await browser.newPage()
    const received = []
    await page.exposeBinding('__testBarrage', (_source, event) => received.push(event))
    await page.setContent('<div id="chat"><div data-index="1"><span class="row">测试用户：旧消息</span></div></div>')
    const result = await page.evaluate(observeChatDom, { selectors: { list:'#chat', item:'div[data-index]', wrapper:'.row', nickname:'', content:'' }, binding:'__testBarrage', pageSession:'fixture' })
    assert.equal(result.status,'watching')
    assert.equal(received.length,0)
    await page.evaluate(() => {
      const node = document.createElement('div'); node.dataset.index='2'; node.innerHTML='<span class="row">测试用户：新消息</span>'
      document.querySelector('#chat').appendChild(node)
    })
    await page.waitForFunction(() => document.querySelector('[data-index="2"]') !== null)
    await new Promise(resolve => setTimeout(resolve,100))
    assert.equal(received.length,1)
    assert.equal(received[0].text,'新消息')
    assert.equal(received[0].source,'dom')
    await page.evaluate(() => {
      const row=document.querySelector('[data-index="2"]')
      row.remove();document.querySelector('#chat').appendChild(row)
    })
    await new Promise(resolve => setTimeout(resolve,100))
    assert.equal(received.length,1)
    await page.evaluate(() => { document.querySelector('#chat').remove() })
    assert.equal(await page.evaluate(() => window.__livecastDomCollector.connected()),false)
  } finally { await browser.close() }
})

test('kuaishou rows are read from the virtual list and survive node recycling', { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: process.env.LIVECAST_BROWSER_SANDBOX !== '0' })
  try {
    const page = await browser.newPage()
    const received = []
    await page.exposeBinding('__testBarrage', (_source, event) => received.push(event))
    await page.setContent('<div class="virt-list__client"><div data-id="1"><div class="comment-cell">用户A：旧消息</div></div></div>')
    const selectors = { list: '.virt-list__client', item: '.comment-cell', wrapper: '', nickname: '', content: '',
      fingerprintAttr: 'data-id', fingerprintParent: true }
    const result = await page.evaluate(observeChatDom, { selectors, binding: '__testBarrage', pageSession: 'ks' })
    assert.equal(result.status, 'watching')
    // Rows already on screen are history, not new comments.
    assert.equal(received.length, 0)

    await page.evaluate(() => {
      const row = document.createElement('div')
      row.dataset.id = '2'
      row.innerHTML = '<div class="comment-cell">用户B：新消息</div>'
      document.querySelector('.virt-list__client').appendChild(row)
    })
    await page.waitForFunction(() => document.querySelectorAll('.comment-cell').length === 2)
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.deepEqual(received.map(event => [event.nickname, event.text]), [['用户B', '新消息']])

    // A virtual list reuses the node: the parent's data-id changes and the text is
    // replaced. That must count as a new comment, not as the old one moving.
    await page.evaluate(() => {
      const cell = document.querySelectorAll('.comment-cell')[1]
      cell.parentElement.dataset.id = '3'
      cell.textContent = '用户C：新消息二'
    })
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.deepEqual(received.map(event => event.text), ['新消息', '新消息二'])
    assert.equal(received[1].nickname, '用户C')
  } finally { await browser.close() }
})
