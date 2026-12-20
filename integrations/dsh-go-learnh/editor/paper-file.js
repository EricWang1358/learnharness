// Local-only Word reader for simple text exam papers. Read one known member,
// never extract a path or follow Word relationships. Keep decompression bounded
// even if the ZIP's declared length is wrong.
const MiB = 1024 * 1024
const limit = 3 * MiB
const documentName = 'word/document.xml'
const invalid = () => new Error('无法读取这份 Word 文件。请在 Word 中另存为未加密的 .docx 或 UTF-8 文本。')
const large = () => new Error('文件太大，请拆分后导入。Word 文件最多 8 MiB，正文最多 3 MiB。')
const unsupported = () => new Error('文件包含图片、表格、公式、自动编号或其他复杂内容。请先将这些内容整理成文字，以免遗漏。')

function verifyCrc(bytes, expected) {
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  if ((~crc >>> 0) !== expected) throw invalid()
}

async function inflate(data, size) {
  let unpack
  try { unpack = new DecompressionStream('deflate-raw') }
  catch { throw new Error('这个浏览器无法解压 Word 文件。请用新版 Edge 或 Chrome 打开编辑器，或改用纯文本。') }
  const reader = new Blob([data]).stream().pipeThrough(unpack).getReader()
  const result = new Uint8Array(size)
  let offset = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (offset + value.length > size) throw invalid()
      result.set(value, offset)
      offset += value.length
    }
  } catch {
    await reader.cancel().catch(() => {})
    throw invalid()
  }
  if (offset !== size) throw invalid()
  return result
}

export async function documentBytes(bytes) {
  if (bytes.length > 8 * MiB) throw large()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const word = n => view.getUint16(n, true)
  const dword = n => view.getUint32(n, true)
  let end = bytes.length - 22
  const first = Math.max(0, end - 65535)
  for (; end >= first; end--) {
    if (dword(end) === 0x06054b50 && end + 22 + word(end + 20) === bytes.length) break
  }
  if (end < first || dword(end + 4) || word(end + 8) !== word(end + 10)) throw invalid()
  const count = word(end + 10)
  const start = dword(end + 16)
  if (count > 1024 || start + dword(end + 12) !== end) throw invalid()
  const named = (at, len) => len === documentName.length &&
    bytes.subarray(at, at + len).every((v, i) => v === documentName.charCodeAt(i))
  let part, pos = start
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || dword(pos) !== 0x02014b50) throw invalid()
    const length = word(pos + 28)
    const next = pos + 46 + length + word(pos + 30) + word(pos + 32)
    if (next > end) throw invalid()
    if (named(pos + 46, length)) {
      if (part || word(pos + 34)) throw invalid()
      const method = word(pos + 10)
      const packed = dword(pos + 20), size = dword(pos + 24), offset = dword(pos + 42)
      if (size > limit) throw large()
      if (offset + 30 > start || dword(offset) !== 0x04034b50 || word(offset + 8) !== method ||
        ((word(pos + 8) | word(offset + 6)) & 1) || ![0, 8].includes(method)) throw invalid()
      const body = offset + 30 + word(offset + 26) + word(offset + 28)
      if (!size || body + packed > start || !named(offset + 30, word(offset + 26))) throw invalid()
      part = { data: bytes.subarray(body, body + packed), size, method, crc: dword(pos + 16) }
    }
    pos = next
  }
  if (!part || pos !== end) throw invalid()
  const xml = part.method === 0 ? part.data : await inflate(part.data, part.size)
  if (xml.length !== part.size) throw invalid()
  verifyCrc(xml, part.crc)
  return xml
}

function decode(bytes) {
  if (bytes.length > limit) throw large()
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8'
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes) }
  catch { throw new Error('正文编码无法识别。请另存为 UTF-8 文本后再试。') }
}

function wordText(source) {
  if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(source)) throw invalid()
  const xml = new DOMParser().parseFromString(source, 'application/xml')
  const root = xml.documentElement
  const ns = root.namespaceURI
  if (root.localName !== 'document' || !['http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'http://purl.oclc.org/ooxml/wordprocessingml/main'].includes(ns)) throw invalid()
  const bodies = xml.getElementsByTagNameNS(ns, 'body')
  if (bodies.length !== 1 || bodies[0].parentElement !== root) throw invalid()
  const lines = []
  // Iterate once in document order, including soft breaks inside the same
  // paragraph. Never treat a style definition or a field instruction as text.
  const nodes = bodies[0].getElementsByTagName('*')
  if (nodes.length > 95000) throw large()
  let line = null
  for (const node of nodes) {
    const tag = node.localName
    if (/^(?:tbl|drawing|pict|sym|imagedata|object|oMath|oMathPara|altChunk|numPr|delText|instrText|fldSimple|AlternateContent|footnoteReference|endnoteReference|subDoc|del|moveFrom|vanish|ruby)$/.test(tag)) throw unsupported()
    if (node.namespaceURI !== ns) continue
    if (tag === 'p') {
      if (node.parentElement !== bodies[0]) throw unsupported()
      if (line) lines.push(line.join(''))
      line = []
    } else if (tag === 't') {
      if (!line || node.childElementCount) throw invalid()
      line.push(node.textContent)
    } else if (tag === 'br' || tag === 'cr') line?.push('\n')
    else if (tag === 'tab' && node.parentElement?.localName === 'r') line?.push('\t')
    else if (tag === 'noBreakHyphen') line?.push('\u2011')
  }
  if (line) lines.push(line.join(''))
  return lines.join('\n')
}

export async function paperText(file) {
  if (!/\.(docx|md|markdown|txt)$/i.test(file.name)) throw new Error('请选择 Word（.docx）、TXT 或 Markdown 试卷。')
  if (file.size > 8 * MiB) throw large()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (/\.docx$/i.test(file.name)) return wordText(decode(await documentBytes(bytes)))
  return decode(bytes)
}
