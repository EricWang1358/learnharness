import { LIMITS, PackError, normalizePack, readPack } from '../lib/pack.js'

// Only read the inert question data from a saved page. Never create a DOM,
// navigate to the file or trust its styling, scripts or review state.
export async function readPortableFile(file) {
  if (/\.json$/i.test(file.name)) {
    if (file.size > LIMITS.bytes) throw new PackError('size')
    return readPack(new Uint8Array(await file.arrayBuffer()), file.name)
  }
  if (!/\.html$/i.test(file.name)) throw new PackError('format')
  // offlineDocument expands <, > and & to six bytes each. Allow headroom
  // for the player itself, then enforce the usual 1 MiB on normalized data.
  if (file.size > LIMITS.bytes * 7) throw new PackError('size')
  const bytes = await file.arrayBuffer()
  let page
  try { page = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new PackError('encoding') }
  const marker = '<div hidden id="payload">'
  const first = page.indexOf(marker)
  const from = first + marker.length
  const to = page.indexOf('</div>', from)
  if (first < 0 || to <= from || first !== page.lastIndexOf(marker)) throw new PackError('format')
  const data = page.slice(from, to)
  if (data.length > 6 * LIMITS.bytes || /[<>&]/.test(data)) throw new PackError('format')
  let pack
  try { pack = JSON.parse(data) }
  catch { throw new PackError('format') }
  return normalizePack(pack)
}
