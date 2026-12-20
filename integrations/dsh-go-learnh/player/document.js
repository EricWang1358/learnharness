// User text is data. It can never close its container or change either CSP hash.
export function offlineDocument(shell, normalizedPack) {
  const token = '__LEARNH_DATA__'
  if (shell.split(token).length !== 2) throw new Error('Missing practice placeholder')
  const map = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026' }
  const data = JSON.stringify(normalizedPack).replace(/[<>&]/gu, c => map[c])
  // Question text can contain replacement patterns like $&, $' and $1.
  return shell.replace(token, () => data)
}
