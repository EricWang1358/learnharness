/** Files required to install and launch the packaged DSH host. */
export const DSH_RUNTIME_FILES = [
	"package.json",
	"package-lock.json",
	"worker.ts",
	"host.ts",
	"providers.ts",
	"model-efforts.ts",
	"desktop-import.ts",
	"desktop-library.ts",
	"workspace.ts",
	"lesson-writer.ts",
	"private-course-tools.ts",
	"private-course-tools.patch.yml",
	"default-model.ts",
	"markdown-artifact.ts",
	"teaching.ts",
	"plugin-inference.ts",
	"managed-agent.ts",
	"managed-checkpoints.ts",
	"managed-plugin-context.ts",
	"host.patch.yml",
	"native-workspace.patch.yml",
];

/** Staged alongside the compiled owner only in the distinct Windows product. */
export const DSH_WINDOWS_PRODUCT_FILES = [
	"windows-product.ts",
	"windows-product.patch.yml",
	"windows-lesson-owner.ts",
	"private-native-lesson-files.ts",
	"native-note-lifecycle.ts",
	"owned-jsonl-writer-provider.ts",
];
