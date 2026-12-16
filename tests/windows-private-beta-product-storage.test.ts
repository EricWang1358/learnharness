import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const productLeaf = "LearnHarness DSH Private Beta";
const fakeBuild = {
	main: "electron/main.cjs", name: "learnharness-dsh-private-beta-product", productName: productLeaf,
	learnharnessPrivateAppId: "io.github.ericwang1358.learnharness.dsh.privatebeta",
	learnharnessDesktopFlavor: "windows-private-dsh-beta-product-v1",
};
type Scenario = "lock-refused" | "profile-revoked" | "anchored" | "replaced-data" | "actual-product-main";

function fixture(t: TestContext, scenario: Scenario) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-product-native-storage-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function write(name: string, bytes: string | Buffer) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, bytes);
		return file;
	}
	for (const name of ["main.cjs", "windows-private-beta.cjs", "windows-private-beta-dsh-entry.cjs",
		"windows-private-beta-product-build.cjs", "windows-private-beta-product-main.cjs"]) {
		write("electron/" + name, fs.readFileSync(new URL("../electron/" + name, import.meta.url)));
	}
	write("package.json", JSON.stringify(fakeBuild));
	write("node_modules/original-fs/index.js", "module.exports=require('node:fs');");
	const exe = write("installed/LearnHarnessDshPrivateBeta.exe", "Only a synthetic resource name, not a PE.");
	const archive = write("installed/resources/app.asar", "Only a synthetic container fixture.");
	const resources = path.dirname(archive);
	for (const name of ["standalone/server.js", "dsh/worker.ts", "dsh/LICENSE-node", "dsh/node.exe", "dsh/node_modules/fake/index.cjs"]) {
		write("installed/resources/server/" + name, "throw new Error('a storage test must never fork or use a runtime');");
	}
	const hold = write("AppData/LearnHarness/data/keep.txt", "synthetic stable data");
	const old = write("AppData/LearnHarness DSH Beta/data/keep.txt", "synthetic older QA beta");
	const manual = write("AppData/LearnHarness DSH Manual First-Hop QA/keep.txt", "synthetic manual probe");
	const product = path.join(root, "AppData", productLeaf);
	fs.mkdirSync(product);
	const eventsPath = path.join(root, "owner-events");
	const logInvocation = "const trace=(value)=>require('node:fs').appendFileSync(" + JSON.stringify(eventsPath) + ",value+'\\n');\n";
	// Only the new native ACL/marker primitive is simulated; the packaged
	// owner checks, split storage binding, filesystem and lock ordering
	// below run the exact production Electron main-process source.
	write("electron/windows-private-beta-product-profile.cjs", logInvocation +
		"module.exports = { PRODUCT_PROFILE_LEAF: " + JSON.stringify(productLeaf) +
		", openPrivateBetaProductProfile(){ trace('open-owned-root'); return Object.freeze({userData:" +
		JSON.stringify(product) + ",revalidate(){ trace('verify-owned-root'); return " +
		String(scenario !== "profile-revoked") + "; }}); } };");
	const appData = path.join(root, "AppData");
	const condition = JSON.stringify(scenario);
	const bootstrap = logInvocation +
		"const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');\n" +
		"const root=" + JSON.stringify(root) + ", product=" + JSON.stringify(product) + ", exe=" + JSON.stringify(exe) +
		", archive=" + JSON.stringify(archive) + ", resources=" + JSON.stringify(resources) + ", appData=" + JSON.stringify(appData) + ";\n" +
		"for (const [k,v] of Object.entries({platform:'win32',arch:'x64',execPath:exe,resourcesPath:resources})) Object.defineProperty(process,k,{value:v});\n" +
		"const paths={}; const scenario=" + condition + ";\n" +
		"const app={isPackaged:true,getAppPath(){return archive;},isReady(){return false;},setName(){trace('private-name');}," +
		"setAppUserModelId(){trace('private-app-id');},getPath(key){return key==='appData'?appData:paths[key];}," +
		"exit(code){trace('exit:'+code);process.exitCode=code;},setPath(key,value){paths[key]=value;trace('set:'+key);},requestSingleInstanceLock(){trace('lock');" +
		"assert.equal(paths.userData,product); for(const dir of ['Chromium','Temp','data']) assert.equal(fs.existsSync(path.join(product,dir)),false);" +
		"return scenario!=='lock-refused'&&scenario!=='actual-product-main';}};\n" +
		"if(scenario==='actual-product-main'){fs.mkdirSync('node_modules/electron',{recursive:true});" +
		"fs.writeFileSync('node_modules/electron/index.js','module.exports={app:globalThis.fakeOwnedApp};');" +
		"globalThis.fakeOwnedApp=app;process.argv.push('--browser-service');require('./electron/main.cjs');}else " +
		"(async()=>{ const prepare=require('./electron/windows-private-beta.cjs').preparePrivateBetaProductOwnedService;\n" +
		"if(scenario==='lock-refused'||scenario==='profile-revoked'){assert.throws(()=>prepare(app),/service ownership was not verified/);trace('closed');return;}\n" +
		"const plan=prepare(app);assert.equal(paths.sessionData,path.join(product,'Chromium')); trace('bound');\n" +
		"if(scenario==='replaced-data'){ fs.renameSync(path.join(product,'data'),path.join(product,'retired-data'));fs.mkdirSync(path.join(product,'data'));" +
		"await assert.rejects(plan.start({port:45001,desktopCapability:'ab'.repeat(32),lifetime:new AbortController().signal}),/service ownership was not verified/);trace('replaced-data-refused');}\n" +
		"})().catch(error=>{console.error(String(error));process.exitCode=1;});";
	const run = spawnSync(process.execPath, ["-e", bootstrap], {
		cwd: root, encoding: "utf8", timeout: 8_000, windowsHide: true,
		env: {
			SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
			APPDATA: root, HOME: root, USERPROFILE: root, NODE_ENV: "test",
		},
	});
	assert.ifError(run.error);
	assert.equal(run.status, scenario === "actual-product-main" ? 2 : 0, run.stderr);
	if (scenario === "actual-product-main") {
		assert.equal(run.stdout, "");
		assert.doesNotMatch(run.stderr, /WINDOW_QA|CLASSROOM_NATIVE_ADMITTED|MODULE_NOT_FOUND/u);
	}
	assert.equal(fs.readFileSync(hold, "utf8"), "synthetic stable data");
	assert.equal(fs.readFileSync(old, "utf8"), "synthetic older QA beta");
	assert.equal(fs.readFileSync(manual, "utf8"), "synthetic manual probe");
	return { events: fs.readFileSync(eventsPath, "utf8").trim().split(/\r?\n/u), product };
}

const start = ["open-owned-root", "private-name", "private-app-id", "set:userData", "lock"];

test("a refused lock or root proof leaves the product directories unopened", t => {
	for (const condition of ["lock-refused", "profile-revoked"] as const) {
		const { events, product } = fixture(t, condition);
		assert.deepEqual(events, [...start, ...(condition === "profile-revoked" ? ["verify-owned-root"] : []), "closed"]);
		assert.deepEqual(fs.readdirSync(product), []);
	}
});

test("only a verified native product root binds session storage after its single-instance lock", t => {
	const { events, product } = fixture(t, "anchored");
	assert.deepEqual(events, [...start, "verify-owned-root", "set:sessionData", "bound"]);
	assert.deepEqual(fs.readdirSync(product).sort(), ["Chromium", "Temp", "data"]);
});

test("a replaced product data directory invalidates the product child before it could fork", t => {
	const { events } = fixture(t, "replaced-data");
	assert.deepEqual(events, [...start, "verify-owned-root", "set:sessionData", "bound", "verify-owned-root", "replaced-data-refused"]);
});


test("the separately stamped actual main reaches only the isolated product profile before a lock refusal", t => {
	const { events, product } = fixture(t, "actual-product-main");
	assert.deepEqual(events, [...start, "exit:2"]);
	assert.deepEqual(fs.readdirSync(product), []);
});
