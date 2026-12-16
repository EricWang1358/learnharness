/**
 * Private Windows beta packaging boundary. The ordinary YAML and CLI do
 * not emit anything. The in-process entries can stage one isolated dir
 * from an exact, clean, reviewed checkout and verified Windows materials.
 * Product acceptance uses a separate package stamp and receipt. Neither
 * entry can launch the app or produce a user ZIP, installer or release.
 */
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { DSH_RUNTIME_FILES, DSH_WINDOWS_PRODUCT_FILES } from "./dsh-runtime-files.mjs";

const require = createRequire(import.meta.url);
const { BETA, BETA_REFUSAL, classifyBuild } = require("../electron/windows-private-beta.cjs");
const ROOT = fs.realpathSync(path.join(import.meta.dirname, ".."));
const CONFIG = "electron-builder.windows-private-beta.yml";
const PRODUCT_BUILD_SOURCE = "electron/windows-private-beta-product-build.cjs";
const REQUIRED_PRODUCT_SHELL_SOURCES = [PRODUCT_BUILD_SOURCE, "electron/windows-private-beta-product-main.cjs"];
const PRODUCT_RECEIPT = "PRODUCT-ACCEPTANCE-NOT-FOR-DISTRIBUTION.json";
const DSH_JSONL_WRITER_DIRECTORY = "private-owned-jsonl-writer";
const PRODUCT_STATUS = "product-acceptance-build-only-unvalidated-do-not-distribute";
const REQUIRED_SHELL_SOURCES = [
	"electron/main.cjs", "electron/windows-private-beta.cjs", "electron/windows-private-beta-dsh-entry.cjs",
	"electron/windows-private-beta-product-profile.cjs", "electron/windows-private-beta-classroom-preload.cjs",
	"electron/windows-private-beta-product-document-witness.cjs",
];
const PACK_GATE = "./scripts/build-windows-private-beta.mjs";
const OUTPUT = "dist/windows-private-dsh-beta";
const INPUT = "dist/windows-private-dsh-beta-inputs/";
const NODE_VERSION = "v26.15.0";
const NODE_ARCHIVE = "node-v26.15.0-win-x64.zip";
const NODE_ARCHIVE_SHA = "879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53";
const ELECTRON_VERSION = "44.9.3";
const ELECTRON_ARCHIVE = "electron-v44.9.3-win32-x64.zip";
const ELECTRON_ARCHIVE_SHA = "41a1ffa0541cb0f2c9b9fe920dd2cef1793ad0ea2ada1a9582958880f4d1b23c";
const ROOT_LOCK = "deceeba14b077bfd3697f47dd86f5b77a6ecae9929a8f922df045a17309cbc92";
const DSH_LOCK = "3e3cce9806084eefc9659e9c6dbb5d22500894bab4dfe2bf42d97edbe562f00c";

class Refusal extends Error {}
const refuse = message => { throw new Refusal(message); };
const inspected = file => fs.lstatSync(file, { throwIfNoEntry: false });
const anchored = file => path.relative(file, fs.realpathSync.native(file)) === "";
const containerProblem = "The unpacked beta contains unrelated or unverified material.";
const shellFilter = ["!**/*", "electron/**/*", "package.json", "node_modules/jose/**/*"];
const resourceRules = [
	["LICENSE", "licenses/LearnHarness-AGPL-3.0.txt"],
	["docs/compaction-accounting.md", "licenses/pi-compaction.md"],
	["docs/parakeet-model.md", "licenses/parakeet-model.md"],
	["docs/licenses/sherpa-onnx.txt", "licenses/sherpa-onnx.txt"],
	["docs/licenses/onnxruntime.txt", "licenses/onnxruntime.txt"],
	["docs/licenses/onnxruntime-third-party.txt", "licenses/onnxruntime-third-party.txt"],
	[".next", "server", ["standalone/**/*", "dsh/**/*"]],
];
const nativeWinDeps = ["@napi-rs/canvas-win32-x64-msvc", "@resvg/resvg-js-win32-x64-msvc", "sherpa-onnx-win-x64"];
const exactKeys = (value, names) => value && typeof value === "object" && !Array.isArray(value) &&
	Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const samePath = (left, right) => typeof left === "string" && typeof right === "string" && path.relative(left, right) === "";
const privateState = /^(?:data|\.fresh-data|auth\.json(?:\..*)?|(?:chatgpt|github-copilot|xai)-credentials\.json(?:\..*)?|\.env(?:\..*)?|\.npmrc)$/iu;

// This supplements, not replaces, the existing build-server.mjs trace
// curation. Only check the fixed runtime roots, never inspect file contents
// or traverse a dependency tree looking for private profile state.
function rejectProfileState(directory) {
	ordinaryDirectory(directory, "fixed server resource root");
	if (fs.readdirSync(directory).some(name => privateState.test(name))) refuse(containerProblem);
}

// Trace curation is performed by build-server.mjs. Neither a Win source
// tree nor a QA result may package escaped or redirected credential paths.
// Only Next's known in-tree dependency aliases are allowed; do not follow
// them here, since their canonical package root is visited independently.
function inspectQaResources(directory, standalone = false, approvedAliases = undefined) {
	ordinaryDirectory(directory, "owned QA resource root");
	let count = 0;
	const forbidden = /^(?:\.env(?:$|[._]|rc$)|\.npmrc$|\.ssh$|\.aws$|\.codex$|\.memory$|\.git$|\.git-credentials$|auth\.json(?:$|[.])|(?:chatgpt|github-copilot|xai)-credentials\.json|credentials\.json$|id_(?:rsa|ed25519)$)/iu;
	const topPackage = parts => parts.length === 1 && parts[0] && !parts[0].startsWith(".") && !parts[0].startsWith("@") ||
		parts.length === 2 && parts[0].startsWith("@") && parts[0].length > 1 && parts[1] && !parts[1].startsWith(".") && !parts[1].startsWith("@");
	function visit(dir, parents) {
		if (parents.length > 64) refuse(containerProblem);
		for (const item of fs.readdirSync(dir)) {
			if (++count > 250_000 || forbidden.test(item)) refuse(containerProblem);
			const entry = path.join(dir, item);
			const stat = fs.lstatSync(entry);
			const parts = [...parents, item];
			if (stat.isSymbolicLink()) {
				if (!standalone || parts[0] !== ".next" || parts[1] !== "node_modules" || !topPackage(parts.slice(2)) ||
					(approvedAliases && !approvedAliases.has("standalone/" + parts.join("/")))) refuse(containerProblem);
				const target = fs.realpathSync.native(entry);
				const rel = path.relative(directory, target).split(path.sep);
				if (rel[0] !== "node_modules" || !topPackage(rel.slice(1))) refuse(containerProblem);
				ordinaryDirectory(target, "in-tree Next alias");
			} else if (stat.isDirectory()) visit(entry, parts);
			else if (!stat.isFile() || stat.nlink !== 1) refuse(containerProblem);
		}
	}
	visit(directory, []);
}

export function betaPlan() {
	return {
		status: "blocked-unverified-dsh-classroom",
		appId: BETA.appId,
		bootstrap: BETA.flavor,
		input: [INPUT + NODE_ARCHIVE, INPUT + ELECTRON_ARCHIVE],
		unpacked: OUTPUT + "/win-unpacked",
		futurePackage: "LearnHarness-DSH-Beta-win-x64.zip",
		// Reference shape only. The YAML itself does not authorize a build.
		builderArgs: ["--config", CONFIG, "--win", "--x64", "--dir", "--publish", "never"],
	};
}

// Load product metadata only for the product route. The ordinary QA
// plan and CLI never need this module in order to refuse a build.
function productIdentity() {
	return require("../" + PRODUCT_BUILD_SOURCE).PRODUCT_BETA;
}

/** Only the product lane resolves this fixed local build helper. Stable
 * and QA material do not need it and the writer is never loaded here. */
function productWriterStage() {
	const staging = require("./dsh-jsonl-writer-stage.mjs");
	if (staging.DSH_JSONL_WRITER_DIRECTORY !== DSH_JSONL_WRITER_DIRECTORY) refuse(containerProblem);
	return staging;
}

function extraMetadata(identity) {
	return {
		name: identity.name, productName: identity.productName, main: "electron/main.cjs",
		learnharnessDesktopFlavor: identity.flavor, learnharnessPrivateAppId: identity.appId,
	};
}

function sameStamp(metadata, identity) {
	return Object.entries(extraMetadata(identity)).every(([key, value]) => metadata?.[key] === value);
}

function acceptedStamp(metadata, product) {
	const identity = product ? productIdentity() : BETA;
	return sameStamp(metadata, identity) && classifyBuild(metadata, {
		platform: "win32", arch: "x64", packaged: true, execPath: identity.executable,
	}) === (product ? "private-beta-product" : "private-beta");
}

function productConfiguration(template) {
	const identity = productIdentity();
	return {
		...template, appId: identity.appId, productName: identity.productName,
		executableName: identity.executable.slice(0, -4), extraMetadata: extraMetadata(identity),
	};
}

/** A read-only description. It is not a packing, launch or release receipt. */
export function productBetaAcceptancePlan() {
	const identity = productIdentity();
	return Object.freeze({
		status: PRODUCT_STATUS, appId: identity.appId, name: identity.name, productName: identity.productName,
		executable: identity.executable, bootstrap: identity.flavor, platform: "win32", arch: "x64", target: "dir",
	});
}

function ordinaryFile(file, label) {
	const info = inspected(file);
	if (!info?.isFile() || info.nlink !== 1 || !anchored(file)) refuse("Missing or redirected " + label + ".");
	return info;
}

function ordinaryDirectory(file, label) {
	if (!inspected(file)?.isDirectory() || !anchored(file)) refuse("Missing or redirected " + label + ".");
}

function digest(file, label) {
	const checked = ordinaryFile(file, label);
	const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fs.fstatSync(handle);
		if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== checked.dev || opened.ino !== checked.ino) {
			refuse("The checked " + label + " changed.");
		}
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(128 * 1024);
		for (let length; (length = fs.readSync(handle, buffer, 0, buffer.length, null)); ) {
			hash.update(buffer.subarray(0, length));
		}
		return hash.digest("hex");
	} finally { fs.closeSync(handle); }
}

function requireDigest(file, expected, label) {
	if (digest(file, label) !== expected) refuse("Hash mismatch in " + label + ".");
}

// Pinned electron-builder calls this before installing dependencies or
// extracting Electron. No CLI, environment setting or prepared directory
// can mint the process-local permit. The ordinary YAML still fails closed.
let qaPermit;
let qaAttempted = false;
export function beforePack(context) {
	const permit = qaPermit;
	if (!permit || permit.used || context?.electronPlatformName !== "win32" || context?.arch !== permit.arch ||
		!samePath(context?.packager?.projectDir, ROOT) || !samePath(context.outDir, permit.output) ||
		!samePath(context.appOutDir, path.join(permit.output, "win-unpacked")) || inspected(context.appOutDir) ||
		context.packager.packagerOptions.publish !== "never" || context.packager.packagerOptions.prepackaged != null ||
		!samePath(context.packager.packagerOptions.config, permit.configFile) ||
		!Array.isArray(context.targets) || context.targets.length !== 0) {
		refuse(BETA_REFUSAL + " No unpacked candidate or ZIP was emitted.");
	}
	const plan = context.packager.packagerOptions.targets;
	const windows = plan?.get?.(permit.windows);
	if (plan?.size !== 1 || windows?.size !== 1 || windows.get(permit.arch)?.join() !== "dir") {
		refuse("The QA build may only stage one unpacked Windows x64 directory.");
	}
	validateBetaShape(context.packager.config, permit.output, permit.files, permit.resourceRules, permit.product);
	if (permit.product && !acceptedStamp(context.packager.config.extraMetadata, true)) refuse(containerProblem);
	requireDigest(permit.configFile, permit.configDigest, "owned QA builder configuration");
	verifyQaSource(permit.commit, permit.tree, permit.product);
	ordinaryDirectory(permit.output, "owned QA output");
	permit.used = true;
}

function validateBetaShape(effective, output, expectedFiles = shellFilter, expectedResources = resourceRules, product = false) {
	const identity = product ? productIdentity() : BETA;
	const targets = effective.win?.target;
	const files = effective.files;
	const resources = effective.extraResources;
	if (!exactKeys(effective, ["extends", "appId", "productName", "executableName", "directories", "electronVersion", "electronDist",
		"beforePack", "npmRebuild", "forceCodeSigning", "publish", "files", "extraResources", "extraMetadata", "win"]) ||
		effective.extends !== null || effective.beforePack !== PACK_GATE || !Array.isArray(files) || files.length !== 1 ||
		!Array.isArray(files[0]?.filter) || files[0].from !== undefined || files[0].to !== undefined ||
		files[0].filter.join("\n") !== expectedFiles.join("\n") || !Array.isArray(resources) || resources.length !== expectedResources.length ||
		!expectedResources.every(([from, to, filter], index) => {
			const entry = resources[index];
			return exactKeys(entry, filter === undefined ? ["from", "to"] : ["from", "to", "filter"]) &&
				entry.from === from && entry.to === to && JSON.stringify(entry.filter) === JSON.stringify(filter);
		}) || effective.appId !== identity.appId || effective.productName !== identity.productName ||
		effective.executableName + ".exe" !== identity.executable || effective.publish !== null ||
		!exactKeys(effective.win, ["target", "signExecutable", "signAndEditExecutable", "publish"]) ||
		effective.win.publish !== null || effective.win.signExecutable !== false ||
		effective.win.signAndEditExecutable !== false || effective.forceCodeSigning !== false ||
		effective.npmRebuild !== false || !exactKeys(effective.directories, ["output", "buildResources"]) ||
		effective.directories.output !== output || effective.directories.buildResources !== "build" ||
		effective.electronVersion !== ELECTRON_VERSION || effective.electronDist !== INPUT + ELECTRON_ARCHIVE ||
		!Array.isArray(targets) || targets.length !== 1 || targets[0]?.target !== "dir" ||
		!Array.isArray(targets[0].arch) || targets[0].arch.join() !== "x64" ||
		!exactKeys(effective.extraMetadata, ["name", "productName", "main", "learnharnessDesktopFlavor", "learnharnessPrivateAppId"]) ||
		!sameStamp(effective.extraMetadata, identity) || (!product && !acceptedStamp(effective.extraMetadata, false))) {
		refuse("The Windows private beta build configuration is not isolated.");
	}
}

async function checkNoUpdateProvider(effective) {
	// This assertion uses the pinned builder itself. It covers the case
	// where --publish never alone would still bake a runtime feed.
	const { getAppUpdatePublishConfiguration } = require("app-builder-lib/out/publish/PublishManager.js");
	const publisher = await getAppUpdatePublishConfiguration({
		config: effective, platformSpecificBuildOptions: effective.win,
	}, null, "x64", false);
	if (publisher !== null) refuse("The Windows private beta must not bake an updater feed.");
}

export async function checkBetaConfiguration(project = ROOT) {
	const { getConfig, validateConfiguration } = require("app-builder-lib/out/util/config/config.js");
	const effective = await getConfig(project, CONFIG, null);
	await validateConfiguration(effective);
	validateBetaShape(effective, OUTPUT);
	await checkNoUpdateProvider(effective);
	return betaPlan();
}

/** Examine the fixed product configuration without creating an output or
 * asking the live Electron classifier for launch approval. The real build
 * separately requires the classifier, exact Git tree and pinned materials. */
export async function checkProductBetaConfiguration(project = ROOT) {
	const { getConfig, validateConfiguration } = require("app-builder-lib/out/util/config/config.js");
	const template = await getConfig(project, CONFIG, null);
	await validateConfiguration(template);
	validateBetaShape(template, OUTPUT);
	const effective = productConfiguration(template);
	await validateConfiguration(effective);
	validateBetaShape(effective, OUTPUT, shellFilter, resourceRules, true);
	await checkNoUpdateProvider(effective);
	return productBetaAcceptancePlan();
}

async function lockedZipMember(archive, member, maxBytes) {
	// The official archive is verified before member extraction. Use the
	// same lock-resolved reader as this electron-builder, without writing it.
	const { Open } = require("unzipper");
	const files = (await Open.file(archive)).files;
	const entries = files.filter(file => file.path === member);
	const entry = entries[0];
	if (entries.length !== 1 || entry.type !== "File" || !Number.isInteger(entry.uncompressedSize) ||
		entry.uncompressedSize <= 0 || entry.uncompressedSize > maxBytes) refuse("An approved archive member could not be verified.");
	const hash = createHash("sha256");
	let length = 0;
	for await (const chunk of entry.stream()) {
		length += chunk.byteLength;
		if (length > entry.uncompressedSize) refuse("An approved archive member changed size.");
		hash.update(chunk);
	}
	if (length !== entry.uncompressedSize) refuse("An approved archive member could not be verified.");
	return hash.digest("hex");
}

async function preflight() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		refuse("Windows x64 verification requires an isolated Windows x64 build runner.");
	}
	if (process.version !== NODE_VERSION) refuse("The pinned complete official Windows Node v26.15.0 is required.");
	const loadedPath = fs.realpathSync.native(process.execPath);
	if (path.basename(loadedPath).toLowerCase() !== "node.exe") refuse("The official Windows node.exe is required.");

	requireDigest(path.join(ROOT, "package-lock.json"), ROOT_LOCK, "root lock");
	requireDigest(path.join(ROOT, "runtime/dsh/package-lock.json"), DSH_LOCK, "DSH lock");
	requireDigest(path.join(ROOT, INPUT, NODE_ARCHIVE), NODE_ARCHIVE_SHA, "official Windows Node archive");
	requireDigest(path.join(ROOT, INPUT, ELECTRON_ARCHIVE), ELECTRON_ARCHIVE_SHA, "official Windows Electron archive");
	if (require("electron/package.json").version !== ELECTRON_VERSION ||
		require("electron-builder/package.json").version !== "26.16.1" || require("app-builder-lib/package.json").version !== "26.16.1" ||
		require("unzipper/package.json").version !== "0.12.5") refuse("The locked Electron build tools are missing.");

	const runtime = path.join(ROOT, ".next", "dsh");
	rejectProfileState(path.join(ROOT, ".next", "standalone"));
	rejectProfileState(runtime);
	const license = path.join(path.dirname(loadedPath), "LICENSE");
	ordinaryFile(license, "official Node distribution license");
	const nodeArchive = path.join(ROOT, INPUT, NODE_ARCHIVE);
	const memberRoot = `node-${NODE_VERSION}-win-x64/`;
	const licenseBytes = fs.readFileSync(license);
	const licenseDigest = await lockedZipMember(nodeArchive, memberRoot + "LICENSE", 256 * 1024);
	const nodeDigest = await lockedZipMember(nodeArchive, memberRoot + "node.exe", 256 * 1024 * 1024);
	if (!licenseBytes.includes("Copyright Node.js contributors") || licenseBytes.length < 1000 ||
		digest(license, "Node license") !== licenseDigest || digest(path.join(runtime, "LICENSE-node"), "DSH Node license") !== licenseDigest) {
		refuse("The original Node license must accompany the DSH runtime.");
	}
	if (digest(loadedPath, "running Windows node.exe") !== nodeDigest ||
		digest(path.join(runtime, "node.exe"), "bundled DSH node.exe") !== nodeDigest) {
		refuse("The bundled DSH Node must match the approved runner Node.");
	}
	ordinaryDirectory(path.join(runtime, "node_modules"), "locked DSH runtime dependencies");
	if (inspected(path.join(runtime, DSH_JSONL_WRITER_DIRECTORY))) refuse(containerProblem);
	for (const name of DSH_RUNTIME_FILES) {
		const source = digest(path.join(ROOT, "runtime", "dsh", name), "reviewed DSH input");
		requireDigest(path.join(runtime, name), source, "staged DSH input");
	}
	for (const name of ["coding-questions", "drawing-pad", "rich-code-blocks", "ui-showcase"]) {
		ordinaryFile(path.join(ROOT, "plugins", name, ".sdk", "index.d.ts"), "generated locked plugin SDK");
	}
	ordinaryFile(path.join(ROOT, ".next", "standalone", "server.js"), "curated Next server");
	for (const name of nativeWinDeps) ordinaryDirectory(path.join(ROOT, ".next", "standalone", "node_modules", name), "Windows native asset");
	if (inspected(path.join(ROOT, OUTPUT))) refuse("Existing beta output is never reused or replaced.");
	return {
		nodeDigest, licenseDigest,
		serverDigest: digest(path.join(ROOT, ".next", "standalone", "server.js"), "curated Next server"),
	};
}

/** A read-only qualification check, not Windows execution, signing or a
 * receipt for packaging. Inspect the known output only, never install it.
 * @param {string} directory
 * @param {{files: Map<string, string>, directories: Set<string>}} [manifest]
 */
export function inspectUnpacked(directory, manifest = undefined) {
	return inspectBetaUnpacked(directory, manifest, false);
}

/** Read-only product check. Never qualify a structural preview without
 * the reviewed shell-byte manifest; this does not mint a packing permit.
 * @param {string} directory
 * @param {{files: Map<string, string>, directories: Set<string>}} manifest
 */
export function inspectProductBetaUnpacked(directory, manifest) {
	return inspectBetaUnpacked(directory, manifest, true);
}

function inspectBetaUnpacked(directory, manifest, product) {
	const identity = product ? productIdentity() : BETA;
	if (product && (!(manifest?.files instanceof Map) || !(manifest.directories instanceof Set) ||
		!REQUIRED_PRODUCT_SHELL_SOURCES.every(name => manifest.files.has(name)))) refuse(containerProblem);
	ordinaryDirectory(directory, "unpacked beta root");
	ordinaryFile(path.join(directory, identity.executable), "private beta executable");
	if (inspected(path.join(directory, "LearnHarness.exe")) || inspected(path.join(directory, "electron.exe")) ||
		(product && inspected(path.join(directory, BETA.executable)))) refuse(containerProblem);
	const resources = path.join(directory, "resources");
	ordinaryDirectory(resources, "beta Resources folder");
	if ([directory, resources].some(root => fs.readdirSync(root).some(name =>
		/^(?:app-update|dev-app-update|latest(?:-.*)?)\.ya?ml$/iu.test(name),
	))) {
		refuse("Private beta cannot contain updater feed metadata.");
	}
	// An explicit Electron zip is unpacked without the builder's normal
	// full cleanup. A future emission step has to demonstrate that no
	// default fallback app was left in the fresh output.
	if (inspected(path.join(resources, "default_app.asar"))) refuse(containerProblem);
	const asar = path.join(resources, "app.asar");
	ordinaryFile(asar, "beta app.asar");
	const { extractFile, listPackage, statFile } = require("@electron/asar");
	const entries = listPackage(asar);
	if (entries.some(name => /(?:^|[\\/])electron-updater(?:[\\/]|$)/iu.test(name))) refuse(containerProblem);
	if (manifest) {
		const seen = new Set();
		for (const raw of entries) {
			const name = raw.replaceAll("\\", "/").replace(/^\//u, "");
			if (seen.has(name)) refuse(containerProblem);
			seen.add(name);
			const info = statFile(asar, name, false);
			if (manifest.directories.has(name)) {
				if (!Object.hasOwn(info, "files")) refuse(containerProblem);
			} else {
				if ((!manifest.files.has(name) && name !== "package.json") || info.link || info.unpacked ||
					!Number.isInteger(info.size) || info.size > 2 * 1024 * 1024) refuse(containerProblem);
				if (name !== "package.json" && createHash("sha256").update(extractFile(asar, name)).digest("hex") !== manifest.files.get(name)) {
					refuse(containerProblem);
				}
			}
		}
		if (seen.size !== manifest.files.size + manifest.directories.size + 1 || !seen.has("package.json")) refuse(containerProblem);
	}
	for (const name of product ? [...REQUIRED_SHELL_SOURCES, ...REQUIRED_PRODUCT_SHELL_SOURCES] : REQUIRED_SHELL_SOURCES) {
		if (!extractFile(asar, name).equals(fs.readFileSync(path.join(ROOT, name)))) refuse(containerProblem);
	}
	const metadata = JSON.parse(extractFile(asar, "package.json").toString("utf8"));
	if (!acceptedStamp(metadata, product)) refuse(containerProblem);
	const server = path.join(resources, "server");
	const runtime = path.join(server, "dsh");
	const standalone = path.join(server, "standalone");
	for (const root of [server, runtime, standalone]) rejectProfileState(root);
	// A structural inspection may recognize source-shaped in-tree aliases.
	// The build-only manifest path must have none in the emitted standalone.
	inspectQaResources(standalone, !manifest);
	inspectQaResources(runtime);
	ordinaryFile(path.join(standalone, "server.js"), "bundled standalone server");
	ordinaryFile(path.join(runtime, "node.exe"), "bundled Windows DSH node");
	ordinaryFile(path.join(runtime, "LICENSE-node"), "bundled Node license");
	ordinaryDirectory(path.join(runtime, "node_modules"), "bundled DSH dependencies");
	for (const name of DSH_RUNTIME_FILES) {
		const source = digest(path.join(ROOT, "runtime", "dsh", name), "reviewed DSH input");
		requireDigest(path.join(runtime, name), source, "bundled DSH input");
	}
	requireDigest(path.join(runtime, "package-lock.json"), DSH_LOCK, "packaged DSH lock");
	if (product) {
		try { productWriterStage().inspectStagedDshJsonlWriter(runtime); }
		catch { refuse(containerProblem); }
		for (const file of DSH_WINDOWS_PRODUCT_FILES) {
			requireDigest(path.join(runtime, file), digest(path.join(ROOT, "runtime", "dsh", file), file), file);
		}
		ordinaryFile(path.join(runtime, "lesson-owner.node"), "native Windows lesson owner");
	} else if ([DSH_JSONL_WRITER_DIRECTORY, "lesson-owner.node", ...DSH_WINDOWS_PRODUCT_FILES]
		.some(file => inspected(path.join(runtime, file)))) refuse(containerProblem);
	return identity.flavor;
}

/** A literal Git tree listing for the Electron shell, not a workspace glob.
 * No source contents from unlisted paths are opened. Raw bytes must match
 * the committed Git blobs (not a Git-ignore verdict or normalized hash).
 */
export function inspectReviewedElectronTree(project, treeListing) {
	const listed = new Map();
	const cases = new Set();
	const directories = new Set(["electron"]);
	for (const entry of treeListing.split("\0").filter(Boolean)) {
		const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(electron\/(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*)$/iu.exec(entry);
		if (!match || cases.has(match[2].toLowerCase()) || privateState.test(match[2].split("/").at(-1))) refuse(containerProblem);
		cases.add(match[2].toLowerCase());
		listed.set(match[2], match[1]);
		for (let parent = path.posix.dirname(match[2]); parent !== "."; parent = path.posix.dirname(parent)) directories.add(parent);
	}
	if (!REQUIRED_SHELL_SOURCES.every(name => listed.has(name))) refuse(containerProblem);
	const files = new Map();
	function scan(relative) {
		const directory = path.join(project, relative);
		ordinaryDirectory(directory, "reviewed Electron source directory");
		for (const item of fs.readdirSync(directory)) {
			const name = relative + "/" + item;
			if (directories.has(name)) { scan(name); continue; }
			const expected = listed.get(name);
			if (!expected) refuse("An unreviewed entry exists in the Electron source tree.");
			const file = path.join(project, name);
			const stat = ordinaryFile(file, "reviewed Electron source");
			if (stat.size > 2 * 1024 * 1024) refuse(containerProblem);
			const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
			try {
				const opened = fs.fstatSync(descriptor);
				if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) refuse(containerProblem);
				const bytes = fs.readFileSync(descriptor);
				if (bytes.length !== stat.size || createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== expected) {
					refuse("An Electron source file does not match its reviewed bytes.");
				}
				files.set(name, createHash("sha256").update(bytes).digest("hex"));
			} finally { fs.closeSync(descriptor); }
		}
	}
	scan("electron");
	if (files.size !== listed.size) refuse(containerProblem);
	return { files, directories };
}

function verifyQaSource(commit, tree, product = false) {
	if (typeof commit !== "string" || !/^[0-9a-f]{40}$/u.test(commit) || typeof tree !== "string" || !/^[0-9a-f]{40}$/u.test(tree) ||
		!samePath(ROOT, fs.realpathSync.native(process.cwd()))) refuse("The caller must select the exact private QA checkout, commit and tree.");
	try {
		const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL", GIT_OPTIONAL_LOCKS: "0" };
		for (const key of ["Path", "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
		const git = (...args) => execFileSync("git", ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
			cwd: ROOT, env, encoding: "utf8", maxBuffer: 1 << 20, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!samePath(git("rev-parse", "--show-toplevel"), ROOT) || git("rev-parse", "--verify", "HEAD") !== commit ||
			git("rev-parse", "--verify", "HEAD^{tree}") !== tree || git("remote") ||
			git("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none") ||
			git("ls-files", "-v", "-z").split("\0").some(entry => entry && !entry.startsWith("H "))) throw new Error();
		const manifest = inspectReviewedElectronTree(ROOT, git("ls-tree", "-r", "-z", tree, "--", "electron"));
		if (product && !REQUIRED_PRODUCT_SHELL_SOURCES.every(name => manifest.files.has(name))) refuse(containerProblem);
		return manifest;
	} catch (error) {
		if (error instanceof Refusal) throw error;
		refuse("The private QA checkout must be exact, clean, and have no remotes or hidden index entries.");
	}
}

/** Build-only resource split, verified with the pinned builder's matcher.
 * The owned overlay supplies only the exact junction replacements; all
 * ordinary Next/DSH files continue to come from their existing build roots.
 */
export function qaAliasResourceRules({ projectRoot, qaRoot, overlayRoot, aliasPaths }) {
	const qaName = path.basename(qaRoot);
	if (!/^\.lh-private-beta-qa-[0-9a-z]{6}$/iu.test(qaName) || !samePath(qaRoot, path.join(projectRoot, "dist", qaName)) ||
		!samePath(overlayRoot, path.join(qaRoot, ".next-alias-overlay")) || !Array.isArray(aliasPaths) || aliasPaths.length !== 8 ||
		new Set(aliasPaths).size !== 8 || aliasPaths.some(name => typeof name !== "string" ||
			!/^standalone\/\.next\/node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(name))) {
		refuse("The fixed private QA alias paths are not an isolated, literal set.");
	}
	const overlayFrom = path.relative(projectRoot, overlayRoot).split(path.sep).join("/");
	const sourceFilter = ["standalone/**/*", "dsh/**/*", ...aliasPaths.flatMap(name => ["!" + name, `!${name}/**/*`])];
	// The pinned matcher tests an ending `node_modules` with a slash.
	// Keep that directory itself, but do not wildcard any of its siblings.
	const overlayFilter = ["standalone/.next/node_modules/", ...aliasPaths.flatMap(name => [name, `${name}/**/*`])];
	const expected = [...resourceRules.slice(0, -1), [".next", "server", sourceFilter], [overlayFrom, "server", overlayFilter]];
	const extraResources = expected.map(([from, to, filter]) => ({ from, to, ...(filter && { filter }) }));
	const { getFileMatchers } = require("app-builder-lib/out/fileMatcher.js");
	const server = path.join(qaRoot, "win-unpacked", "resources", "server");
	const origin = path.join(projectRoot, ".next");
	const matchers = getFileMatchers({ extraResources }, "extraResources", path.dirname(server), {
		macroExpander: value => value, customBuildOptions: {}, globalOutDir: qaRoot, defaultSrc: projectRoot,
	});
	const original = matchers?.find(matcher => samePath(matcher.from, origin));
	const replacement = matchers?.find(matcher => samePath(matcher.from, overlayRoot));
	if (matchers?.length !== expected.length || !original || !replacement || !samePath(original.to, server) || !samePath(replacement.to, server)) {
		refuse("The locked builder did not resolve separate QA source and overlay matchers.");
	}
	const source = original.createFilter();
	const overlay = replacement.createFilter();
	const file = { isDirectory: () => false };
	const directory = { isDirectory: () => true };
	const sourceFile = name => source(path.join(origin, name), file);
	const overlayFile = name => overlay(path.join(overlayRoot, name), file);
	if (!sourceFile("standalone/server.js") || !sourceFile("dsh/worker.ts") || overlayFile("standalone/server.js") || overlayFile("dsh/worker.ts") ||
		overlayFile("standalone/.next/node_modules/wrong-alias/package.json")) refuse("The QA matchers did not preserve ordinary standalone and DSH inputs.");
	for (const relative of aliasPaths) {
		const nested = `${relative}/nested/.probe.cjs`;
		if (source(path.join(origin, relative), directory) || sourceFile(relative) || sourceFile(nested) ||
			!overlay(path.join(overlayRoot, relative), directory) || !overlayFile(nested)) {
			refuse("The locked builder would still copy a source junction or omit its QA replacement.");
		}
		for (let parent = path.posix.dirname(relative); parent !== "."; parent = path.posix.dirname(parent)) {
			if (!source(path.join(origin, parent), directory) || !overlay(path.join(overlayRoot, parent), directory)) {
				refuse("A QA resource matcher would prune a required alias parent.");
			}
		}
	}
	return { expected, extraResources };
}

/** Build-only and programmatic, with the original QA stamp. Never
 * install, launch or share the output. This is not a CLI override.
 * @param {{reviewedCommit?: string, reviewedTree?: string}} [review]
 */
export async function buildPrivateWindowsBetaForQa(review) {
	return stagePrivateWindowsBeta(review, false);
}

/** Build-only and programmatic, with a distinct product stamp. The exact
 * reviewed source must already recognize that stamp. This grants no start,
 * trial, publishing or distribution authority.
 * @param {{reviewedCommit?: string, reviewedTree?: string, native?: {compiler: string, nodeSdk: string}}} [review]
 */
export async function buildPrivateWindowsBetaForProductAcceptance(review) {
	return stagePrivateWindowsBeta(review, true);
}

async function stagePrivateWindowsBeta({ reviewedCommit, reviewedTree, native } = {}, product) {
	if (process.platform !== "win32" || process.arch !== "x64") refuse("Windows x64 verification requires an isolated Windows x64 build runner.");
	if (qaAttempted) refuse("This process has already attempted a private QA build.");
	qaAttempted = true;
	const manifest = verifyQaSource(reviewedCommit, reviewedTree, product);
	const identity = product ? productIdentity() : BETA;
	if (product && !acceptedStamp(extraMetadata(identity), true)) {
		refuse("The reviewed source does not recognize the private Windows product stamp.");
	}
	// Both variants require the same exact literal Electron inventory,
	// not the YAML glob or a stable provider dependency.
	const files = ["!**/*", ...Array.from(manifest.files.keys()).sort(), "package.json"];
	rejectProfileState(ROOT);
	ordinaryDirectory(path.join(ROOT, "node_modules"), "locked local build dependencies");
	if (product) await checkProductBetaConfiguration();
	else await checkBetaConfiguration();
	const material = await preflight();
	inspectQaResources(path.join(ROOT, ".next", "dsh"));
	const dist = path.join(ROOT, "dist");
	ordinaryDirectory(dist, "private QA parent directory");
	// This prefix is the alias verifier's fixed physical staging contract.
	// Each invocation owns a new directory. The app stamp and exact receipt,
	// never the temporary path, distinguish an acceptance build from QA.
	const output = fs.mkdtempSync(path.join(dist, ".lh-private-beta-qa-"));
	const unpacked = path.join(output, "win-unpacked");
	let accepted = false;
	try {
		ordinaryDirectory(output, "owned QA output");
		const aliasStager = await import("./private-beta-next-aliases.mjs");
		const aliasReceipt = await aliasStager.preparePrivateBetaNextAliasOverlay({ projectRoot: ROOT, qaRoot: output });
		const aliases = aliasStager.PRIVATE_BETA_NEXT_ALIAS_PATHS;
		if (!Array.isArray(aliases) || !Array.isArray(aliasReceipt?.aliases) ||
			aliasReceipt.aliases.length !== aliases.length || !aliases.every(name => aliasReceipt.aliases.filter(entry => entry.relative === name).length === 1)) {
			refuse("The fixed QA junction overlay has no matching materialization receipt.");
		}
		const resourcesPlan = qaAliasResourceRules({ projectRoot: ROOT, qaRoot: output, overlayRoot: aliasReceipt.overlayRoot, aliasPaths: aliases });
		inspectQaResources(path.join(ROOT, ".next", "standalone"), true, new Set(aliases));
		inspectQaResources(path.join(aliasReceipt.overlayRoot, "standalone"));
		const { build, Platform, Arch } = require("electron-builder");
		// Do NOT use a config override for `files`. This pinned builder
		// merges arrays and would retain the broad template glob. Replace
		// its list in a new explicit configuration, then reparse that file.
		const { getConfig, validateConfiguration } = require("app-builder-lib/out/util/config/config.js");
		const reference = await getConfig(ROOT, CONFIG, null);
		await validateConfiguration(reference);
		validateBetaShape(reference, OUTPUT);
		const template = product ? productConfiguration(reference) : reference;
		template.directories.output = output;
		template.files = [{ filter: [...files] }];
		template.extraResources = resourcesPlan.extraResources;
		const configFile = path.join(output, product ? "product-acceptance-builder-input.json" : "qa-builder-input.json");
		fs.writeFileSync(configFile, JSON.stringify(template) + "\n", { flag: "wx", mode: 0o600 });
		const effective = await getConfig(ROOT, configFile, null);
		await validateConfiguration(effective);
		validateBetaShape(effective, output, files, resourcesPlan.expected, product);
		await checkNoUpdateProvider(effective);
		const permit = {
			used: false, product, output, arch: Arch.x64, windows: Platform.WINDOWS, commit: reviewedCommit, tree: reviewedTree, files,
			resourceRules: resourcesPlan.expected,
			configFile, configDigest: digest(configFile, "owned QA builder configuration"),
		};
		qaPermit = permit;
		let artifacts;
		try {
			artifacts = await build({ projectDir: ROOT, config: configFile, targets: Platform.WINDOWS.createTarget("dir", Arch.x64), publish: "never" });
		} finally { qaPermit = undefined; }
		requireDigest(configFile, permit.configDigest, "owned QA builder configuration");
		fs.unlinkSync(configFile);
		if (!permit.used || !Array.isArray(artifacts) || artifacts.length !== 0) refuse("The QA invocation did not produce the intended unpacked directory.");
		ordinaryDirectory(unpacked, "new unpacked private QA directory");
		const resources = path.join(unpacked, "resources");
		ordinaryDirectory(resources, "new unpacked private QA resources");
		const defaultApp = path.join(resources, "default_app.asar");
		if (inspected(defaultApp)) {
			const electronZip = path.join(ROOT, INPUT, ELECTRON_ARCHIVE);
			requireDigest(electronZip, ELECTRON_ARCHIVE_SHA, "official Windows Electron archive");
			const expected = await lockedZipMember(electronZip, "resources/default_app.asar", 16 * 1024 * 1024);
			requireDigest(defaultApp, expected, "official default Electron app in the new build");
			// Remove only the verified vendor placeholder in our new output.
			fs.unlinkSync(defaultApp);
		}
		const server = path.join(resources, "server");
		const runtime = path.join(server, "dsh");
		ordinaryDirectory(server, "new unpacked private QA server resources");
		ordinaryDirectory(runtime, "new unpacked private QA runtime resources");
		// Only this reviewed product has the fixed writer material. Generate
		// it inside the already-owned new portable directory, never in the
		// shared .next DSH inputs or in any QA/stable artifact. Only the
		// product worker mounts it at runtime after native admission.
		const productWriter = product ? productWriterStage().stageDshJsonlWriter(ROOT, runtime) : undefined;
		let nativeOwner;
		if (product) {
			for (const file of DSH_WINDOWS_PRODUCT_FILES) {
				fs.copyFileSync(path.join(ROOT, "runtime", "dsh", file), path.join(runtime, file), fs.constants.COPYFILE_EXCL);
			}
			const { buildWindowsLessonOwner } = await import("./build-windows-lesson-owner.mjs");
			nativeOwner = buildWindowsLessonOwner(runtime, native);
		}
		inspectBetaUnpacked(unpacked, manifest, product);
		verifyQaSource(reviewedCommit, reviewedTree, product);
		await aliasStager.verifyPrivateBetaNextAliasOutput(server, aliasReceipt);
		await aliasStager.discardPrivateBetaNextAliasOverlay(aliasReceipt);
		if (fs.readdirSync(output).some(name => name !== "win-unpacked" && name !== "builder-effective-config.yaml" && name !== "builder-debug.yml")) {
			refuse("The QA invocation did not leave only its intended unpacked directory.");
		}
		requireDigest(path.join(server, "standalone", "server.js"), material.serverDigest, "packaged server");
		requireDigest(path.join(server, "dsh", "node.exe"), material.nodeDigest, "packaged bundled Node");
		requireDigest(path.join(server, "dsh", "LICENSE-node"), material.licenseDigest, "packaged Node license");
		for (const name of nativeWinDeps) ordinaryDirectory(path.join(server, "standalone", "node_modules", name), "packaged Windows native asset");
		for (const [source, to] of resourceRules.slice(0, -1)) {
			requireDigest(path.join(resources, to), digest(path.join(ROOT, source), "reviewed license"), "packaged license");
		}
		// This binds the entire final portable directory, including the
		// writer and its notice. It does not replace the separately required
		// native no-reparse/stream checks or any real lesson verification.
		const portableContents = product
			? require("./private-beta-portable-manifest.mjs").capturePrivateBetaPortableManifest(unpacked)
			: undefined;
		if (productWriter) {
			requireDigest(path.join(runtime, "lesson-owner.node"), nativeOwner.sha256, "packaged native owner");
			const exactWriter = productWriterStage().inspectStagedDshJsonlWriter(runtime);
			if (exactWriter.sha256 !== productWriter.sha256 || exactWriter.source !== productWriter.source ||
				exactWriter.distribution !== productWriter.distribution) refuse(containerProblem);
		}
		const receipt = {
			status: product ? PRODUCT_STATUS : "qa-only-unvalidated-do-not-distribute",
			...(product && { appId: identity.appId, executable: identity.executable, bootstrap: identity.flavor }),
			commit: reviewedCommit, tree: reviewedTree, directory: unpacked,
			materializedNextAliases: aliasReceipt.aliases.map(({ relative, sha256, files: count, bytes }) => ({ relative, sha256, files: count, bytes })),
			...(portableContents && { portableContents }),
			...(nativeOwner && { nativeOwner }),
			...(productWriter && { verifiedDshWriter: {
				sha256: productWriter.sha256, sourceSha256: productWriter.source, distributionSha256: productWriter.distribution,
			} }),
			appAsarSha256: digest(path.join(resources, "app.asar"), "packaged QA ASAR"),
			executableSha256: digest(path.join(unpacked, identity.executable), "private beta executable"),
		};
		fs.writeFileSync(path.join(output, product ? PRODUCT_RECEIPT : "QA-ONLY-NOT-FOR-DISTRIBUTION.json"), JSON.stringify(receipt) + "\n",
			{ flag: "wx", mode: 0o600 });
		accepted = true;
		return Object.freeze(receipt);
	} finally {
		if (!accepted && inspected(output)?.isDirectory() && anchored(output)) fs.rmSync(output, { recursive: true, force: true });
	}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	try {
		const arg = process.argv[2];
		if (process.argv.length === 3 && arg === "--plan") {
			await checkBetaConfiguration();
			console.log(JSON.stringify(betaPlan(), null, 2));
		} else if (process.argv.length === 3 && arg === "--check-materials") {
			await checkBetaConfiguration();
			await preflight();
			console.log("Material checked only. " + BETA_REFUSAL);
		} else {
			// Do not let an option, marker file or environment variable stand
			// in for the production DSH admission and Windows launch evidence.
			beforePack();
		}
	} catch (error) {
		console.error(error instanceof Refusal ? error.message : "Windows private beta verification failed.");
		process.exitCode = 2;
	}
}
