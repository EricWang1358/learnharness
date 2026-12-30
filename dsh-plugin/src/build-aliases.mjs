// Every browser entry, including the component fixtures, resolves dependencies
// from the plugin's lockfile even when importing a shared desktop view.
const bridge='./src/desktop-bridge.jsx'
export const browserAliases=Object.freeze({
  'lucide-react':'./node_modules/lucide-react',
  '@/src/core':bridge,
  '@/components/ui/hint':bridge,
  '@/components/ui-effects/hooks':bridge,
  '@/components/ui-effects/primitives':bridge,
  '@/lib/utils':bridge,
  '@/components/ui/glyph-mark':'../components/ui/glyph-mark.tsx',
})
