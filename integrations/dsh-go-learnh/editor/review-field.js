import { readReviewFile } from './review-file.js'

// Both offline pages use a real local file picker. A failed read clears the
// previous preview so the action can never silently use an older list.
export function reviewPicker(input, status, action, trigger) {
  const file = document.createElement('input')
  file.type = 'file'
  file.hidden = true
  file.accept = '.txt'
  file.id = 'review-file'
  const pick = trigger('读取 TXT 清单', () => file.click())
  file.onchange = async () => {
    const source = file.files?.[0]
    file.value = ''
    if (!source || file.disabled) return
    file.disabled = pick.disabled = input.disabled = action.disabled = true
    input.value = ''
    input.dispatchEvent(new Event('input'))
    try {
      const marker = await readReviewFile(source)
      if (!input.isConnected) return
      input.value = marker
      input.dispatchEvent(new Event('input'))
    } catch (error) {
      status.textContent = error.message
    } finally {
      file.disabled = pick.disabled = input.disabled = action.disabled = false
    }
  }
  return [file, pick]
}
