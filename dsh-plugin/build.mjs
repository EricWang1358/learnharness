import { build } from 'esbuild'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const root = import.meta.dirname
const require = createRequire(import.meta.url)
const out = await build({
  absWorkingDir: root, entryPoints: ['src/launcher.jsx'], bundle: true, write: false,
  tsconfigRaw: {compilerOptions: {alwaysStrict:true}},
  external: ['react', 'react-dom/client'], format: 'cjs', platform: 'browser',
  target: ['chrome112', 'safari17', 'firefox120'], jsx: 'automatic',
  alias: {
    // Shared views use the plugin's pinned icon package in this bundle.
    'lucide-react': './node_modules/lucide-react',
    '@/src/core': './src/desktop-bridge.jsx',
    '@/components/ui/hint': './src/desktop-bridge.jsx',
    '@/components/ui-effects/hooks': './src/desktop-bridge.jsx',
    '@/components/ui-effects/primitives': './src/desktop-bridge.jsx',
    '@/lib/utils': './src/desktop-bridge.jsx',
    '@/components/ui/glyph-mark': '../components/ui/glyph-mark.tsx',
  },
  loader: { '.css': 'text' }, legalComments: 'none', minify: true, charset: 'utf8',
})
function emit(file, body) {
  const target = path.join(root, file)
  const normalized = body.replaceAll('\r\n', '\n')
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== normalized) throw Error(file + ' needs a rebuild')
  } else fs.writeFileSync(target, normalized)
}
emit('client.js', '// Generated from src/launcher.jsx by node build.mjs. See NOTICE.md.\n' +
  "window.__ModuleLoader__.load({id:'dsh-learnharness',factory:require=>(module=>{\n" +
  out.outputFiles[0].text + '\nreturn module.exports.default(require)})({exports:{}})})\n')
let notice = '# Runtime dependencies\n\nReact and React DOM are provided by DSH. The client bundle includes the following software.\n'
for (const [name, file] of [['lucide-react','LICENSE'],['katex','LICENSE'],['marked','LICENSE.md']]) {
  const dir = path.dirname(require.resolve(name + '/package.json'))
  notice += '\n## ' + name + '\n\n' + fs.readFileSync(path.join(dir, file), 'utf8').trim() + '\n'
}
emit('NOTICE.md', notice)
