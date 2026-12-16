import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
	discardPrivateBetaNextAliasOverlay, preparePrivateBetaNextAliasOverlay, PRIVATE_BETA_NEXT_ALIAS_PATHS,
	verifyPrivateBetaNextAliasOutput,
} from "../scripts/private-beta-next-aliases.mjs";

const lockBytes = fs.readFileSync(new URL("../package-lock.json", import.meta.url));
const lock = JSON.parse(lockBytes.toString("utf8"));
const require = createRequire(import.meta.url);
const { copyDir, DO_NOT_USE_HARD_LINKS } = require("builder-util/out/fs.js");
const aliases = [
	["pdfjs-dist-29912611d2e8a9df", "pdfjs-dist"],
	["puppeteer-core-3cc12a7b2479c6f0", "puppeteer-core"],
	["shiki-43d062b67f27bbdc", "shiki"],
	["@silvia-odwyer/photon-node-7e3f0fa95cf5be5e", "@silvia-odwyer/photon-node"],
	["@resvg/resvg-js-e5b1c6a35b487cd5", "@resvg/resvg-js"],
	["@napi-rs/canvas-1a9ce9c965db10fa", "@napi-rs/canvas"],
	["@earendil-works/pi-agent-core-5d200ad36c59a00e", "@earendil-works/pi-agent-core"],
	["@earendil-works/pi-ai-5e96b54476ded9ea", "@earendil-works/pi-ai"],
] as const;
const relative = (alias: string) => `standalone/.next/node_modules/${alias}`;
const write = (file: string, content: string | Buffer) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content, { flag: "wx" });
};
const symlink = (target: string, link: string) => fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-beta-aliases-fixture-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const projectRoot = path.join(root, "project"), next = path.join(projectRoot, ".next");
	const dist = path.join(projectRoot, "dist");
	fs.mkdirSync(dist, { recursive: true });
	const qaRoot = fs.mkdtempSync(path.join(dist, ".lh-private-beta-qa-"));
	const output = path.join(qaRoot, "win-unpacked", "resources", "server");
	const target = (name: string) => path.join(next, "standalone", "node_modules", name);
	const link = (alias: string) => path.join(next, relative(alias));
	const notAResource = path.join(root, "outside", "inert.txt");
	const dshSentinel = path.join(next, "dsh", "owner-fixture.ts");
	write(notAResource, "sentinel outside project\n");
	write(dshSentinel, "untouched staging\n");
	write(path.join(projectRoot, "package-lock.json"), lockBytes);
	for (const [alias, name] of aliases) {
		const version = lock.packages[`node_modules/${name}`].version;
		const manifest = JSON.stringify({ name, version });
		write(path.join(projectRoot, "node_modules", name, "package.json"), manifest);
		if (name !== "pdfjs-dist") write(path.join(target(name), "package.json"), manifest);
		write(path.join(target(name), "lib", "bytes.dat"), Buffer.from(`ordinary independent fixture bytes: ${name}\n\0`));
		fs.mkdirSync(path.dirname(link(alias)), { recursive: true });
		symlink(target(name), link(alias));
	}
	return { root, projectRoot, qaRoot, output, target, link, notAResource, dshSentinel, prepare: () => preparePrivateBetaNextAliasOverlay({ projectRoot, qaRoot }) };
}

async function packageFixture(f: ReturnType<typeof fixture>, stage: string) {
	const native = path.join("standalone", "node_modules");
	await copyDir(path.join(f.projectRoot, ".next", native), path.join(f.output, native), { isUseHardLink: DO_NOT_USE_HARD_LINKS });
	await copyDir(stage, f.output, { isUseHardLink: DO_NOT_USE_HARD_LINKS });
}

test("all and only the eight verified aliases become ordinary, relocatable package bytes", async t => {
	const f = fixture(t);
	assert.deepEqual(PRIVATE_BETA_NEXT_ALIAS_PATHS, aliases.map(([alias]) => relative(alias)));
	const receipt = f.prepare();
	assert.deepEqual(receipt.aliases.map(alias => alias.relative), PRIVATE_BETA_NEXT_ALIAS_PATHS);
	for (const [alias, name] of aliases) {
		const copied = path.join(receipt.overlayRoot, relative(alias));
		const data = path.join(copied, "lib", "bytes.dat");
		assert.ok(fs.lstatSync(copied).isDirectory());
		assert.equal(fs.lstatSync(data).nlink, 1);
		assert.deepEqual(fs.readFileSync(data), fs.readFileSync(path.join(f.target(name), "lib", "bytes.dat")));
		assert.equal(fs.readlinkSync(f.link(alias)), f.target(name));
		assert.equal(fs.existsSync(path.join(copied, "package.json")), name !== "pdfjs-dist");
	}
	assert.equal(fs.readFileSync(f.dshSentinel, "utf8"), "untouched staging\n");
	assert.deepEqual(fs.readdirSync(receipt.overlayRoot), ["standalone"]);
	assert.equal(require("builder-util/package.json").version, "26.16.0");
	await packageFixture(f, receipt.overlayRoot);
	assert.throws(() => verifyPrivateBetaNextAliasOutput(f.output, { ...receipt }), /no matching owned QA result/);
	verifyPrivateBetaNextAliasOutput(f.output, receipt);
	discardPrivateBetaNextAliasOverlay(receipt);
	assert.equal(fs.existsSync(receipt.overlayRoot), false);
	assert.deepEqual(fs.readdirSync(f.qaRoot), ["win-unpacked"]);

	fs.renameSync(path.join(f.projectRoot, ".next"), path.join(f.projectRoot, "relocated-original-source"));
	for (const [alias, name] of aliases) {
		const copy = path.join(f.output, relative(alias));
		assert.ok(fs.lstatSync(copy).isDirectory());
		assert.equal(fs.readFileSync(path.join(copy, "lib", "bytes.dat"), "utf8"), `ordinary independent fixture bytes: ${name}\n\0`);
	}
	assert.equal(fs.readFileSync(f.notAResource, "utf8"), "sentinel outside project\n");
});

test("unrecognized, misplaced, stale-lock, and unowned sources are refused before staging", async t => {
	await t.test("unlisted alias", t => {
		const f = fixture(t);
		symlink(f.target("shiki"), f.link("unlisted-alias"));
		assert.throws(f.prepare, /alias set changed/);
		assert.deepEqual(fs.readdirSync(f.qaRoot), []);
	});
	await t.test("in-tree wrong package and external directory", t => {
		const f = fixture(t);
		const alias = f.link("shiki-43d062b67f27bbdc");
		for (const [index, out] of [f.target("pdfjs-dist"), path.dirname(f.notAResource)].entries()) {
			fs.renameSync(alias, path.join(f.root, `retired-link-${index}`));
			symlink(out, alias);
			assert.throws(f.prepare, /no longer names its fixed package/);
			assert.deepEqual(fs.readdirSync(f.qaRoot), []);
		}
		assert.equal(fs.readFileSync(f.notAResource, "utf8"), "sentinel outside project\n");
	});
	await t.test("lock or package version mismatch and nonempty QA root", t => {
		const f = fixture(t);
		const actual = path.join(f.projectRoot, "package-lock.json");
		fs.appendFileSync(actual, "\n");
		assert.throws(f.prepare, /reviewed dependency lock/);
		fs.writeFileSync(actual, lockBytes);
		fs.writeFileSync(path.join(f.projectRoot, "node_modules", "pdfjs-dist", "package.json"), JSON.stringify({ name: "pdfjs-dist", version: "0.0.0" }));
		assert.throws(f.prepare, /package no longer matches/);
		fs.writeFileSync(path.join(f.projectRoot, "node_modules", "pdfjs-dist", "package.json"),
			JSON.stringify({ name: "pdfjs-dist", version: lock.packages["node_modules/pdfjs-dist"].version }));
		fs.rmSync(path.join(f.target("shiki"), "package.json"));
		assert.throws(f.prepare, /resource file is redirected/);
		write(path.join(f.qaRoot, "occupied.txt"), "untouched\n");
		assert.throws(f.prepare, /fresh owned directory/);
		assert.equal(fs.readFileSync(path.join(f.qaRoot, "occupied.txt"), "utf8"), "untouched\n");
	});
});

test("the materializer refuses linked package contents and a replacement of the fixed source directory", async t => {
	await t.test("nested redirect and multi-link are not followed", t => {
		const f = fixture(t);
		symlink(path.dirname(f.notAResource), path.join(f.target("shiki"), "lib", "foreign"));
		assert.throws(f.prepare, /redirected, multiply linked or too large/);
		assert.equal(fs.readFileSync(f.notAResource, "utf8"), "sentinel outside project\n");
	});
	await t.test("hard-linked ordinary data is refused", t => {
		const f = fixture(t);
		fs.linkSync(path.join(f.target("shiki"), "lib", "bytes.dat"), path.join(f.root, "second-link"));
		assert.throws(f.prepare, /multiply linked/);
	});
	await t.test("a sparse oversized member is refused before reading its body", t => {
		const f = fixture(t);
		fs.truncateSync(path.join(f.target("shiki"), "lib", "bytes.dat"), 8 * 1024 * 1024 + 1);
		assert.throws(f.prepare, /too large/);
	});
	await t.test("same bytes reinstalled at a new directory identity are not accepted", async t => {
		const f = fixture(t);
		const receipt = f.prepare();
		await packageFixture(f, receipt.overlayRoot);
		const moved = path.join(f.root, "original-package");
		fs.renameSync(f.target("shiki"), moved);
		fs.cpSync(moved, f.target("shiki"), { recursive: true });
		assert.throws(() => verifyPrivateBetaNextAliasOutput(f.output, receipt), /directory changed/);
		assert.throws(() => discardPrivateBetaNextAliasOverlay(receipt), /not eligible for cleanup/);
	});
});

test("the post-pack proof rejects tampered bytes and source-bound finished aliases", async t => {
	const f = fixture(t);
	const receipt = f.prepare();
	await packageFixture(f, receipt.overlayRoot);
	const destination = path.join(f.output, relative("shiki-43d062b67f27bbdc"));
	const original = fs.readFileSync(path.join(destination, "lib", "bytes.dat"));
	fs.writeFileSync(path.join(destination, "lib", "bytes.dat"), Buffer.alloc(original.length, 42));
	assert.throws(() => verifyPrivateBetaNextAliasOutput(f.output, receipt), /not its verified ordinary package copy/);
	fs.writeFileSync(path.join(destination, "lib", "bytes.dat"), original);
	const canonicalCopy = path.join(f.output, "standalone", "node_modules", "shiki", "lib", "bytes.dat");
	fs.writeFileSync(canonicalCopy, Buffer.alloc(original.length, 42));
	assert.throws(() => verifyPrivateBetaNextAliasOutput(f.output, receipt), /not its verified ordinary package copy/);
	fs.writeFileSync(canonicalCopy, original);
	fs.renameSync(destination, path.join(f.root, "displaced-package"));
	symlink(f.target("shiki"), destination);
	assert.throws(() => verifyPrivateBetaNextAliasOutput(f.output, receipt), /a directory changed or is redirected/);
	assert.throws(() => discardPrivateBetaNextAliasOverlay(receipt), /not eligible for cleanup/);
});
