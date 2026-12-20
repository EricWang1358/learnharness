import { readReview } from '../lib/review.js'
import { reviewLine } from '../editor/review-file.js'
import { reviewPicker } from '../editor/review-field.js'
import { button, closeSheet, el, sheet, small } from './presentation.js'
import { chooseQuestions } from './selection.js'

export function revisit(pack, digest, labels, begin) {
  const input = el('textarea')
  input.rows = 4
  input.maxLength = 12000
  input.spellcheck = false
  input.id = 'review-text'
  input.setAttribute('aria-label', '粘贴复习清单')
  input.placeholder = '粘贴清单，保留最后一行 LearnH-1…'
  const status = small('')
  status.setAttribute('role', 'alert')
  input.oninput = () => { status.textContent = '' }
  const check = button('核对清单', async () => {
    const snapshot = input.value
    check.disabled = true
    try {
      const id = await digest
      if (snapshot !== input.value || !input.isConnected || !input.closest('dialog[open]')) return
      if (!id) throw new Error('浏览器无法核对这份题单。请用新版浏览器打开，或按题号手动挑题。')
      const records = readReview(reviewLine(snapshot), id, pack.questions.length)
      if (records.every(s => s === 'passed')) {
        status.textContent = '清单中所有题都已独立完成。你仍可以从题单中自行挑题。'
        return
      }
      // Only the chooser sees these statuses. The player never restores,
      // replaces or trusts another device's results as local attempts.
      const results = records.map(outcome => outcome === 'remaining' ? null : { outcome })
      chooseQuestions(pack, { results }, labels, begin, true)
    } catch (error) { status.textContent = error.message }
    finally { check.disabled = false }
  }, 'primary')
  check.id = 'review-check'
  sheet('从清单选题', el('section', 'stack',
    small('请使用「' + pack.title + '」的复习清单。核对后可选待复测或未作答的题，不会改动本页记录。'),
    input, ...reviewPicker(input, status, check, button), status),
  el('div', 'bottom', button('取消', closeSheet), check))
}

export function saveList(text) {
  // A plain text export works without clipboard permission or any storage.
  const link = el('a')
  link.download = 'LearnH-review.txt'
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}
