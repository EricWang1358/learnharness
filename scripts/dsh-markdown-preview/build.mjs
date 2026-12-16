import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { adaptPinnedCodeBlock, adaptPinnedRenderer } from "./display-policy.mjs";

assert.equal(process.argv.length, 2, "This stage accepts no paths or other arguments");
assert.ok(process.execArgv.includes("--preserve-symlinks"), "Use node --preserve-symlinks to preserve the two lock boundaries");
assert.ok(!process.env.ESBUILD_BINARY_PATH, "Do not override the locked esbuild binary");

const root = resolve(import.meta.dirname, "../..");
const runtime = join(root, "runtime", "dsh");
const component = join(root, "components", "dsh-preview");
const generated = join(component, ".dsh-markdown-assets");
const leaf = join(import.meta.dirname, "leaf.tsx.in");
const version = "0.3.0-rc.1";
const docName = "@deepseek-ai/dsh-client-ui-sidebar-documentpreview";
const primName = "@deepseek-ai/dsh-client-ui-primitives";
const lockDigests = {
	app: "71913c01a147c2a2d02ed93cf8d43d76d5d6e320a9530608931969a563f89e5e",
	dsh: "3e3cce9806084eefc9659e9c6dbb5d22500894bab4dfe2bf42d97edbe562f00c",
};
// Canonical (lock, relative package path, SHA-256) inventory in the audited
// Next display-only build. Includes every original compiler input and font,
// before display-policy transforms; no checkout/install path is hashed.
const reviewedSources = "4b70b244a959b894749581b2238639140f6ac02b8e1c703821f2d0c1329406e3";
const hostReact = ["react", "react-dom", "react/jsx-runtime"];
const fileFont = /\.(?:woff2?|ttf)$/u;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const slash = path => path.split(sep).join("/");
function inside(parent, path) {
	const child = relative(parent, path);
	return child !== "" && !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

const installs = await Promise.all([["app", root], ["dsh", runtime]].map(async ([id, base]) => {
	const lockBytes = await readFile(join(base, "package-lock.json"));
	assert.equal(sha(lockBytes), lockDigests[id], "Review the changed " + id + " lock before building the preview");
	return { id, physical: await realpath(join(base, "node_modules")), lock: JSON.parse(lockBytes).packages };
}));
const [app, dsh] = installs;
// The physical install trees must not overlap; the lexical runtime importer
// can still resolve legitimate hoisted browser deps from the app lock.
assert.notEqual(app.physical, dsh.physical);
assert.ok(!inside(app.physical, dsh.physical) && !inside(dsh.physical, app.physical));

const fromApp = createRequire(join(root, "package.json"));
const fromDSH = createRequire(join(runtime, "package.json"));
async function checkedPackage(from, install, name, expected) {
	const descriptorPath = from.resolve(name + "/package.json");
	assert.ok(inside(install.physical, await realpath(descriptorPath)), "Unexpected installed package root: " + name);
	const descriptor = JSON.parse(await readFile(descriptorPath));
	assert.equal(descriptor.name, name);
	assert.equal(descriptor.version, expected, "Unexpected installed package version: " + name);
	assert.equal(install.lock["node_modules/" + name]?.version, expected);
	return descriptor;
}
for (const [name, expected] of [["esbuild", "0.28.2"], ["typescript", "5.9.3"], ["react", "19.2.8"], ["react-dom", "19.2.8"]]) {
	await checkedPackage(fromApp, app, name, expected);
}
for (const name of [docName, primName]) {
	assert.equal((await checkedPackage(fromDSH, dsh, name, version)).license, "MIT");
}
const esbuild = fromApp("esbuild");
const ts = fromApp("typescript");
assert.equal(esbuild.version, "0.28.2");
assert.equal(ts.version, "5.9.3");

const body = fromDSH.resolve(docName + "/src/client/markdown/MarkdownBody.tsx");
const text = fromDSH.resolve(primName + "/src/client/markdown/MarkdownText.tsx");
const delegate = fromDSH.resolve(primName + "/src/client/markdown/MarkdownDelegate.tsx");
const renderer = join(dirname(text), "render.tsx");
const codeBlock = join(dirname(text), "CodeBlock.tsx");
const pinned = new Map();
for (const [name, path, digest] of [
	["MarkdownBody", body, "ce069631662f59bd88db2e6f2d7c8830ffd87caf0c0936bb04f552163e2ad85d"],
	["MarkdownText", text, "3ccc7c40185c816794c78cd228fbb09331e80ca56e9c439913c9b3eb6053353f"],
	["render", renderer, "a06b26937a2f15805bddc251affc8126f017b0e7a1cfc1ed1fbd84863af303f3"],
	["CodeBlock", codeBlock, "b590026a4911f4707c716cb2a01fa089ce124ae26678a85e3f6a9a14e7fb1034"],
]) {
	const physical = await realpath(path);
	assert.ok(inside(dsh.physical, physical));
	assert.equal(sha(await readFile(physical)), digest, "Reviewed RC source changed: " + name);
	pinned.set(physical, digest);
}
const realRenderer = await realpath(renderer);
const realCodeBlock = await realpath(codeBlock);

async function hashes(directory, base = directory) {
	const list = [];
	for (const item of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, item.name);
		if (item.isDirectory()) list.push(...await hashes(path, base));
		else if (item.isFile()) list.push([slash(relative(base, path)), sha(await readFile(path))]);
		else assert.fail("Unexpected generated file kind; no symlinks or special files");
	}
	return list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

const staged = await mkdtemp(join(component, ".dsh-markdown-stage-"));
try {
	const payload = join(staged, "payload");
	const result = await esbuild.build({
		absWorkingDir: dirname(leaf), tsconfigRaw: {},
		entryPoints: { preview: leaf }, outdir: payload, write: false, metafile: true,
		preserveSymlinks: true, bundle: true, format: "esm", splitting: true, platform: "browser",
		target: ["chrome130"], jsx: "automatic", minify: true, sourcemap: false, legalComments: "external",
		outExtension: { ".js": ".mjs" }, assetNames: "assets/[name]-[hash]", chunkNames: "chunks/[name]-[hash]",
		define: { "process.env.NODE_ENV": '"production"' },
		loader: { ".in": "tsx", ".module.css": "local-css", ".css": "css", ".woff2": "file", ".woff": "file", ".ttf": "file" },
		plugins: [{
			name: "pinned-display-only-source",
			setup(build) {
				build.onResolve({ filter: /^official-markdown-body-source$/ }, args => {
					assert.equal(args.importer, leaf);
					return { path: body };
				});
				build.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, args => {
					assert.ok(args.importer === body || args.importer === leaf, "The official DSH client loader is not allowed");
					return { path: "isolated-primitives", namespace: "scoped-rc" };
				});
				build.onLoad({ filter: /^isolated-primitives$/, namespace: "scoped-rc" }, () => ({
					contents: "export { MarkdownText } from " + JSON.stringify(text) +
						"; export { MarkdownDelegateProvider } from " + JSON.stringify(delegate) + ";",
					resolveDir: dirname(leaf), loader: "js",
				}));
				build.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, args => {
					assert.ok(hostReact.includes(args.path), "Only the Next host React contract may be external");
					return { path: args.path, external: true };
				});
				build.onLoad({ filter: /[\\/](?:render|CodeBlock)\.tsx$/ }, async args => {
					const physical = await realpath(args.path);
					if (physical !== realRenderer && physical !== realCodeBlock) return;
					const input = await readFile(physical, "utf8");
					assert.equal(sha(input), pinned.get(physical), "Reviewed RC render policy input changed");
					return {
						contents: physical === realRenderer ? adaptPinnedRenderer(ts, input, physical) : adaptPinnedCodeBlock(input),
						loader: "tsx", resolveDir: dirname(args.path),
					};
				});
			},
		}],
	});

	const inputs = [];
	const files = new Set();
	const packageRoots = new Map();
	const allowedOfficial = new Set([docName, primName, "@deepseek-ai/dsh-util-code-language", "@deepseek-ai/dsh-util-workspace-path"]);
	for (const input of Object.keys(result.metafile.inputs)) {
		if (input === "scoped-rc:isolated-primitives" || resolve(dirname(leaf), input) === leaf) continue;
		const actual = await realpath(resolve(dirname(leaf), input));
		const install = installs.find(({ physical }) => inside(physical, actual));
		assert.ok(install, "An input resolved outside the two lock-backed installs");
		const key = slash(relative(install.physical, actual));
		assert.ok(!/(?:^|\/node_modules\/)react(?:-dom)?\//u.test(key), "Intermediate preview cannot embed React");
		assert.ok(!files.has(actual), "A duplicate physical source entered the preview graph");
		files.add(actual);
		inputs.push(JSON.stringify([install.id, key, sha(await readFile(actual))]));

		const marker = "/node_modules/";
		const deepest = key.lastIndexOf(marker);
		const start = deepest < 0 ? 0 : deepest + marker.length;
		const parts = key.slice(start).split("/");
		const name = parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
		assert.ok(!name.startsWith("@deepseek-ai/") || allowedOfficial.has(name), "No DSH gateway, worker, or workspace loader");
		const lockPath = "node_modules/" + key.slice(0, start) + name;
		const pkg = join(install.physical, key.slice(0, start) + name);
		packageRoots.set(pkg, { name, lock: install.lock[lockPath] });
	}
	assert.equal(inputs.filter(s => s.startsWith('["app",')).length, 367);
	assert.equal(inputs.filter(s => s.startsWith('["dsh",')).length, 118);
	assert.equal(sha("[" + inputs.sort().join(",") + "]"), reviewedSources, "Reviewed two-lock source graph changed");
	for (const path of pinned.keys()) assert.ok(files.has(path));

	const emitted = new Map();
	for (const file of result.outputFiles) {
		assert.ok(inside(payload, file.path));
		const name = slash(relative(payload, file.path));
		assert.match(name, /^(?:preview\.(?:mjs|css)(?:\.LEGAL\.txt)?|chunks\/[A-Za-z0-9._-]+\.(?:mjs|css)(?:\.LEGAL\.txt)?|assets\/[A-Za-z0-9._-]+\.(?:woff2?|ttf))$/u);
		assert.ok(!emitted.has(name));
		if (/\.(?:mjs|css)$/u.test(name)) {
			const code = file.text;
			assert.ok(!/sourceMappingURL\s*=/u.test(code), "No source maps in the generated preview");
			for (const base of [root, app.physical, dsh.physical]) {
				assert.ok(!code.includes(base) && !code.includes(slash(base)) &&
					!code.includes(JSON.stringify(base).slice(1, -1)), "No checkout or install paths in the generated preview");
			}
		}
		emitted.set(name, file.contents);
	}
	const external = new Set();
	for (const output of Object.values(result.metafile.outputs)) {
		for (const item of output.imports) {
			if (item.external) external.add(item.path);
			else {
				const target = resolve(dirname(leaf), item.path);
				assert.ok(inside(payload, target) && emitted.has(slash(relative(payload, target))), "Compiled dependency escaped its fixed payload");
			}
		}
	}
	assert.deepEqual([...external].sort(), hostReact);
	const styles = [...emitted.keys()].filter(file => file.endsWith(".css")).sort();
	assert.equal(styles.length, 2);
	assert.ok(styles.includes("preview.css") && styles.some(path => /^chunks\/frontmatter-fields-[A-Za-z0-9]+\.css$/u.test(path)));
	const fonts = new Set();
	for (const sheet of styles) {
		const css = Buffer.from(emitted.get(sheet)).toString("utf8");
		assert.ok(!/@import\s/u.test(css));
		for (const [, url] of css.matchAll(/url\((?:["'])?([^"')]+)(?:["'])?\)/gu)) {
			assert.match(url, /^(?:\.\.\/|\.\/)?assets\/[A-Za-z0-9._-]+\.(?:woff2?|ttf)$/u, "Only local packaged fonts are permitted");
			const local = resolve(payload, dirname(sheet), url);
			assert.ok(inside(join(payload, "assets"), local));
			const name = slash(relative(payload, local));
			assert.ok(emitted.has(name));
			fonts.add(name);
		}
	}
	assert.equal(fonts.size, 60);
	assert.equal([...emitted.keys()].filter(name => fileFont.test(name)).length, fonts.size);

	// Keep original dependency notices with the optional prebuild. They are not
	// a public route and must be included as notices when a consumer ships it.
	for (const [directory, { name, lock }] of packageRoots) {
		const descriptor = JSON.parse(await readFile(join(directory, "package.json")));
		assert.equal(descriptor.name, name);
		assert.equal(descriptor.version, lock?.version);
		assert.ok(typeof lock?.integrity === "string");
		const notes = (await readdir(directory, { withFileTypes: true })).filter(item =>
			item.isFile() && /^(?:licen[cs]e|copying|notice)[-_.A-Za-z0-9]*$/iu.test(item.name));
		assert.ok(notes.length, "A bundled package is missing a license notice: " + name);
		for (const item of notes) {
			const rel = "licenses/" + name.replaceAll("@", "").replaceAll("/", "-") + "-" + descriptor.version + "-" + item.name;
			assert.match(rel, /^licenses\/[-_.A-Za-z0-9]+$/u);
			const bytes = await readFile(join(directory, item.name));
			if (emitted.has(rel)) assert.deepEqual(emitted.get(rel), bytes);
			else emitted.set(rel, bytes);
		}
	}
	emitted.set("styles.mjs", Buffer.from(styles.map(style => "import " + JSON.stringify("./" + style) + ";").join("\n") + "\n"));
	for (const [file, bytes] of emitted) {
		const target = join(payload, file);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, bytes, { flag: "wx" });
	}
	const inventory = await hashes(payload);
	await writeFile(join(payload, "manifest.json"), JSON.stringify({
		version: 1, dshRc: version, lockDigests, sourceGraphSha256: reviewedSources, hostReact,
		appSources: 367, dshSources: 118, fonts: fonts.size, files: inventory,
	}, null, 2) + "\n", { flag: "wx" });
	const before = await lstat(generated).catch(error => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (before) {
		assert.ok(before.isDirectory(), "Refusing to replace a non-directory preview payload");
		assert.deepEqual(await hashes(generated), await hashes(payload),
			"Existing preview payload differs; use a clean build checkout, never overwrite unverified assets");
	} else {
		await rename(payload, generated);
	}
	console.log(JSON.stringify({ officialRc: version, appSources: 367, dshSources: 118, otherInstallRoots: 0,
		embeddedReact: 0, hostReact, fontAssets: fonts.size, verifiedExisting: Boolean(before) }));
} finally {
	await rm(staged, { recursive: true, force: true });
}
