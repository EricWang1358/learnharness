import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	beforePack, betaPlan, buildPrivateWindowsBetaForProductAcceptance, checkBetaConfiguration,
	checkProductBetaConfiguration, inspectProductBetaUnpacked, inspectReviewedElectronTree, inspectUnpacked,
	productBetaAcceptancePlan,
} from "../../scripts/build-windows-private-beta.mjs";
import { DSH_RUNTIME_FILES, DSH_WINDOWS_PRODUCT_FILES } from "../../scripts/dsh-runtime-files.mjs";
import { stageDshJsonlWriter } from "../../scripts/dsh-jsonl-writer-stage.mjs";
import { capturePrivateBetaPortableManifest } from "../../scripts/private-beta-portable-manifest.mjs";

const require = createRequire(import.meta.url);
const { PRODUCT_BETA } = require("../../electron/windows-private-beta-product-build.cjs");
const { BETA, BETA_REFUSAL, classifyBuild } = require("../../electron/windows-private-beta.cjs");
const productBuild = "electron/windows-private-beta-product-build.cjs";
const productMain = "electron/windows-private-beta-product-main.cjs";
const qaConfig = "electron-builder.windows-private-beta.yml";
const script = new URL("../../scripts/build-windows-private-beta.mjs", import.meta.url);
const productRequired = [
	"electron/main.cjs", "electron/windows-private-beta.cjs", "electron/windows-private-beta-dsh-entry.cjs",
	"electron/windows-private-beta-product-profile.cjs", "electron/windows-private-beta-classroom-preload.cjs",
	"electron/windows-private-beta-product-document-witness.cjs", productBuild, productMain,
] as const;

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-win-product-pack-synthetic-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function write(name: string, body: string | Buffer) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, body);
		return file;
	}
	return { root, write };
}
function stamped(identity: typeof PRODUCT_BETA) {
	return {
		name: identity.name, productName: identity.productName, main: "electron/main.cjs",
		learnharnessDesktopFlavor: identity.flavor, learnharnessPrivateAppId: identity.appId,
	};
}

test("read-only product stamp and locked pack plan never change the ordinary QA template", async () => {
	assert.deepEqual(PRODUCT_BETA, {
		name: "learnharness-dsh-private-beta-product", productName: "LearnHarness DSH Private Beta",
		appId: "io.github.ericwang1358.learnharness.dsh.privatebeta", executable: "LearnHarnessDshPrivateBeta.exe",
		flavor: "windows-private-dsh-beta-product-v1",
	});
	assert.ok(Object.isFrozen(PRODUCT_BETA));
	const before = fs.readFileSync(new URL("../../" + qaConfig, import.meta.url));
	const checked = await checkProductBetaConfiguration();
	assert.deepEqual(checked, productBetaAcceptancePlan());
	assert.deepEqual(checked, {
		status: "product-acceptance-build-only-unvalidated-do-not-distribute",
		appId: PRODUCT_BETA.appId, name: PRODUCT_BETA.name, productName: PRODUCT_BETA.productName,
		executable: PRODUCT_BETA.executable, bootstrap: PRODUCT_BETA.flavor, platform: "win32", arch: "x64", target: "dir",
	});
	assert.ok(Object.isFrozen(checked));
	assert.deepEqual(await checkBetaConfiguration(), betaPlan());
	assert.notEqual(checked.appId, betaPlan().appId);
	assert.deepEqual(fs.readFileSync(new URL("../../" + qaConfig, import.meta.url)), before);
});

test("product acceptance rejects relabelling or widening the ordinary source config", async t => {
	const f = fixture(t);
	f.write("package.json", JSON.stringify({ name: "synthetic-pack-fixture", version: "1.0.0", main: "electron/main.cjs" }));
	const original = fs.readFileSync(new URL("../../" + qaConfig, import.meta.url), "utf8");
	for (const edited of [
		original.replace("appId: " + BETA.appId, "appId: " + PRODUCT_BETA.appId),
		original.replace("signExecutable: false", "signExecutable: true"),
		original.replace("target: dir", "target: nsis"),
		original.replace("electronVersion: 44.9.3", "electronVersion: 44.9.4"),
		original.replace("publish: null\nfiles:", "publish:\n  - provider: generic\n    url: https://invalid.invalid/\nfiles:"),
	]) {
		assert.notEqual(edited, original);
		f.write(qaConfig, edited);
		await assert.rejects(checkProductBetaConfiguration(f.root), /not isolated/u);
	}
	assert.equal(fs.existsSync(path.join(f.root, "dist")), false);
});

test("neither a product-labelled CLI invocation nor a direct builder hook is a permit", async t => {
	const f = fixture(t);
	f.write("PRODUCT-ACCEPTANCE-NOT-FOR-DISTRIBUTION.json", "{}");
	const env: NodeJS.ProcessEnv = {
		NODE_ENV: "test", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
		APPDATA: f.root, HOME: f.root, USERPROFILE: f.root, LOCALAPPDATA: f.root, TMP: f.root, TEMP: f.root, TMPDIR: f.root,
		LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_WINDOWS_PRIVATE_BETA_PRODUCT: "1",
	};
	for (const args of [[], ["--product-acceptance"], ["--prepare-product-acceptance"], ["--publish", "always"], ["--zip"]]) {
		const result = spawnSync(process.execPath, [fileURLToPath(script), ...args], {
			cwd: f.root, env, encoding: "utf8", timeout: 10_000, windowsHide: true,
		});
		assert.ifError(result.error);
		assert.equal(result.status, 2, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr.trim(), BETA_REFUSAL + " No unpacked candidate or ZIP was emitted.");
	}
	assert.throws(() => beforePack({
		electronPlatformName: "win32", targets: [],
		packager: { config: { extraMetadata: stamped(PRODUCT_BETA) } },
	}), /No unpacked candidate or ZIP was emitted/u);
	await assert.rejects(buildPrivateWindowsBetaForProductAcceptance(), /isolated Windows x64 build runner|exact private QA checkout/u);
	assert.deepEqual(fs.readdirSync(f.root), ["PRODUCT-ACCEPTANCE-NOT-FOR-DISTRIBUTION.json"]);
});

test("product ASAR qualification requires both reviewed product shell files and the exact distinct classifier", async t => {
	const f = fixture(t);
	const build = "dist/.lh-private-beta-qa-Pr4Q0e/win-unpacked";
	const stage = path.join(f.root, build);
	const resources = build + "/resources/";
	const archive = path.join(stage, "resources", "app.asar");
	const source = path.join(f.root, "asar-source");
	let gitListing = "";
	const hasProductMain = fs.existsSync(new URL("../../" + productMain, import.meta.url));
	for (const name of productRequired) {
		if (name === productMain && !hasProductMain) continue;
		const bytes = fs.readFileSync(new URL("../../" + name, import.meta.url));
		f.write("asar-source/" + name, bytes);
		const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
		gitListing += "100644 blob " + blob + "\t" + name + "\0";
	}
	const manifest = inspectReviewedElectronTree(source, gitListing);
	const { createPackage, uncache } = require("@electron/asar");
	async function packageFixture(identity: typeof PRODUCT_BETA) {
		f.write("asar-source/package.json", JSON.stringify(stamped(identity)));
		uncache(archive);
		await createPackage(source, archive);
	}
	f.write(build + "/" + PRODUCT_BETA.executable, "inert fixture, never executable");
	f.write(resources + "server/standalone/server.js", "inert fixture");
	f.write(resources + "server/dsh/node.exe", "inert node fixture");
	f.write(resources + "server/dsh/LICENSE-node", "inert licence fixture");
	f.write(resources + "server/dsh/node_modules/synthetic/package.json", "{}");
	for (const name of DSH_RUNTIME_FILES) {
		f.write(resources + "server/dsh/" + name, fs.readFileSync(new URL("../../runtime/dsh/" + name, import.meta.url)));
	}
	await packageFixture(PRODUCT_BETA);
	const identity = { platform: "win32", arch: "x64", packaged: true, execPath: PRODUCT_BETA.executable };
	assert.throws(() => Reflect.apply(inspectProductBetaUnpacked, undefined, [stage]), /unrelated or unverified material/u);
	assert.throws(() => inspectUnpacked(stage, manifest), /Missing or redirected private beta executable/u);
	if (!hasProductMain) {
		assert.notEqual(classifyBuild(stamped(PRODUCT_BETA), identity), "private-beta-product");
		assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /unrelated or unverified material/u);
		return;
	}
	assert.equal(classifyBuild(stamped(PRODUCT_BETA), identity), "private-beta-product");
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /unrelated or unverified material/u, "a correct ASAR cannot stand in for the staged writer");
	const vendor = "node_modules/@deepseek-ai/dsh-session-persistence-jsonl/";
	for (const name of ["package.json", "LICENSE", "lib/index.js", "src/storage.ts"]) {
		f.write(resources + "server/dsh/" + vendor + name, fs.readFileSync(new URL("../../runtime/dsh/" + vendor + name, import.meta.url)));
	}
	f.write("package-lock.json", fs.readFileSync(new URL("../../package-lock.json", import.meta.url)));
	const stagedWriter = stageDshJsonlWriter(f.root, path.join(stage, "resources", "server", "dsh"));
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), "the writer alone does not supply the Windows host");
	const productFiles = DSH_WINDOWS_PRODUCT_FILES.map(name => f.write(resources + "server/dsh/" + name,
		fs.readFileSync(new URL("../../runtime/dsh/" + name, import.meta.url))));
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /native Windows lesson owner/u);
	// Structural inspection only. The real builder compiles and hashes the
	// native module before sealing and verifying the package manifest.
	productFiles.push(f.write(resources + "server/dsh/lesson-owner.node", "inert structure fixture"));
	assert.equal(inspectProductBetaUnpacked(stage, manifest), PRODUCT_BETA.flavor);
	const originalManifest = capturePrivateBetaPortableManifest(stage);
	const originalWriter = fs.readFileSync(stagedWriter.module);
	fs.writeFileSync(stagedWriter.module, "export const incorrect = true;");
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /unrelated or unverified material/u);
	assert.notEqual(capturePrivateBetaPortableManifest(stage).sha256, originalManifest.sha256);
	fs.writeFileSync(stagedWriter.module, originalWriter);
	assert.deepEqual(capturePrivateBetaPortableManifest(stage), originalManifest);
	const altered = { files: new Map(manifest.files), directories: manifest.directories };
	altered.files.delete(productBuild);
	assert.throws(() => inspectProductBetaUnpacked(stage, altered), /unrelated or unverified material/u);
	const oldExe = f.write(build + "/" + BETA.executable, "inert QA fixture");
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /unrelated or unverified material/u);
	fs.unlinkSync(oldExe);
	const feed = f.write(resources + "app-update.yml", "inert feed fixture");
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /cannot contain updater feed/u);
	fs.unlinkSync(feed);
	await packageFixture(BETA);
	assert.throws(() => inspectProductBetaUnpacked(stage, manifest), /unrelated or unverified material/u);
	fs.renameSync(path.join(stage, PRODUCT_BETA.executable), path.join(stage, BETA.executable));
	assert.throws(() => inspectUnpacked(stage, manifest), /unrelated or unverified material/u, "the stamped QA package cannot carry the product writer");
	fs.rmSync(path.dirname(stagedWriter.module), { recursive: true });
	assert.throws(() => inspectUnpacked(stage, manifest), /unrelated or unverified material/u);
	for (const file of productFiles) fs.unlinkSync(file);
	assert.equal(inspectUnpacked(stage, manifest), BETA.flavor, "QA's original shape remains accepted without the product writer");
	assert.deepEqual(fs.readdirSync(path.dirname(stage)), ["win-unpacked"], "inspection creates no receipt or deliverable");
});
