// Exact compile-time declarations only. No runtime shim for a missing prebuild;
// the explicit offline stage must run before a product consumer imports the component.
declare module "@/components/dsh-preview/.dsh-markdown-assets/preview.mjs" {
	import type { ComponentType } from "react";
	export const RcDisplayLeaf: ComponentType<Readonly<{ text: string }>>;
}
declare module "@/components/dsh-preview/.dsh-markdown-assets/styles.mjs" {}
