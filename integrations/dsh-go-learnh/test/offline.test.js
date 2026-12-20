import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizePack, readPack } from '../lib/pack.js'
import { fresh, submit } from '../lib/practice.js'
import { offlineDocument } from '../player/document.js'

const shell = '<div id="payload" hidden>__LEARNH_DATA__</div>'
const synthetic = prompt => normalizePack({
  format: 'learnh.practice', version: 1, title: '中文 / Practice', questions: [{ prompt }],
})

test('portable HTML embeds only inert data, including tag-like code and replacement tokens', () => {
  const source = synthetic('</div><script>alert(0)</script>&amp;\n\n$1 $& $\' $$ $' + '\x60' + ' __LEARNH_DATA__ 👩🏼‍🎓')
  const html = offlineDocument(shell, source)
  const embedded = html.slice(html.indexOf('>') + 1, -6)
  assert.doesNotMatch(embedded, /[<>&]/)
  assert.deepEqual(JSON.parse(embedded), source)
  assert.deepEqual(readPack(new TextEncoder().encode(embedded), 'practice.json'), source)
  assert.throws(() => offlineDocument(shell + shell, source))
  assert.throws(() => offlineDocument('incomplete', source))
})

test('both hosts count Unicode scalars and reject lone surrogates without relying on newer WebView helpers', () => {
  const pack = synthetic('📖'.repeat(500))
  assert.throws(() => synthetic('\udc00'))
  assert.throws(() => synthetic('text\ud811'))
  const state = fresh(pack)
  for (const text of ['\udfff', '📚'.repeat(601)]) {
    assert.throws(() => submit(state, pack, { text }))
    assert.equal(state.run.phase, 'answer')
  }
  submit(state, pack, { text: '📚'.repeat(600) })
  assert.equal(state.results[0].text, '📚'.repeat(600))
})
