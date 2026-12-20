// Offline artifacts only. No release, install or registry publish.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sample } from '../integrations/dsh-go-learnh/lib/sample.js'
import { readPack } from '../integrations/dsh-go-learnh/lib/pack.js'
import { offlineDocument } from '../integrations/dsh-go-learnh/player/document.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
// Like scripts/dsh-markdown-preview, reuse the exact compiler already
// reviewed for this app. No second installation or runtime dependency.
const fromApp = createRequire(join(root, 'package.json'))
const compiler = fromApp('esbuild')
if (process.env.ESBUILD_BINARY_PATH || compiler.version !== '0.28.2' ||
  fromApp('./package-lock.json').packages['node_modules/esbuild']?.version !== compiler.version) {
  throw new Error('Run npm ci in the repository root and use its locked esbuild binary')
}
const plugin = join(root, 'integrations', 'dsh-go-learnh')
const destination = resolve(root, process.argv[2] || 'dist/learnh-phone')
const sha = (data, format = 'base64') => createHash('sha256').update(data).digest(format)
const npm = process.env.npm_execpath
if (!npm) throw new Error('Run with npm run desktop:dsh:phone')
await mkdir(destination, { recursive: true })
async function page(folder, define = {}) {
  const dir = join(plugin, folder)
  const source = async name => (await readFile(join(dir, name), 'utf8')).replaceAll('\r\n', '\n')
  const { outputFiles } = await compiler.build({
    entryPoints: [join(dir, 'main.js')], bundle: true, write: false, format: 'iife', define,
    legalComments: 'inline', minify: true, charset: 'utf8', target: 'es2022', platform: 'browser',
  })
  const script = outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
  const css = await source('style.css')
  return (await source('index.html'))
    .replace('__STYLE_HASH__', sha(css))
    .replace('__SCRIPT_HASH__', sha(script))
    .replace('__STYLE__', () => css)
    .replace('__SCRIPT__', () => script)
}
const shell = await page('player')
const html = await page('editor', { __PRACTICE_DOCUMENT__: JSON.stringify(shell) })
const [info] = JSON.parse(execFileSync(process.execPath, [
  npm, 'pack', '--offline', '--ignore-scripts', '--pack-destination', destination, '--json',
], { cwd: plugin, windowsHide: true, encoding: 'utf8' }))
if (info.files.some(({ path }) => !/^lib\/[a-z-]+(?:\.d\.ts|\.js)$|^(?:cordis\.patch\.yml|package\.json|README\.md|LICENSE)$/.test(path))) {
  throw new Error('Unexpected file in mobile plugin package')
}
const files = ['LearnH-editor.html', 'LearnH-sample.json', info.filename]
await writeFile(join(destination, 'LearnH-editor.html'), html)
await writeFile(join(destination, 'LearnH-sample.json'), JSON.stringify(sample))
// Keep each teaching example separate. The desktop shell below contains no
// questions. A unit of work exported by a learner should only have their pack.
for (const [lab, player] of [
  ['Agent-Lab.zh-CN.json', 'LearnH-practice.html'],
  ['Queue-Lab.zh-CN.json', 'Queue-Lab.zh-CN.html'],
]) {
  const cases = readPack(await readFile(join(plugin, 'examples', lab)), lab)
  await writeFile(join(destination, lab), JSON.stringify(cases))
  await writeFile(join(destination, player), offlineDocument(shell, cases))
  files.push(lab, player)
}
const sums = []
for (const name of files) {
  const bytes = await readFile(join(destination, name))
  console.log(name, bytes.length, 'bytes')
  sums.push(sha(bytes, 'hex') + '  ' + name)
}
await writeFile(join(destination, 'SHA256SUMS.txt'), sums.join('\n') + '\n')

// The desktop downloads these as data on demand. In particular, never
// serve the standalone editor as a page on the classroom's own origin.
if (process.argv[3] === '--desktop') {
  const assets = { plugin: info.filename, editor: 'LearnH-editor.html', player: 'LearnH-practice.html' }
  for (const [kind, name] of Object.entries(assets)) {
    const bytes = kind === 'player' ? Buffer.from(shell, 'utf8') : await readFile(join(destination, name))
    await writeFile(join(destination, kind + '.json'), JSON.stringify({
      name, sha256: sha(bytes, 'hex'), data: bytes.toString('base64'),
    }))
  }
}
