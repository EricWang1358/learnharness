"use strict";

// Launch with Electron and a fresh --user-data-dir. This test has no server,
// app preload, visible windows, or workspace. Its only input is the slider.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { app, BrowserWindow, session } = require("electron");
const { createHtmlPreviews } = require("../../electron/dsh-html-preview.cjs");

assert.ok(app.commandLine.hasSwitch("user-data-dir"), "Pass an isolated --user-data-dir");
app.commandLine.appendSwitch("disable-background-networking");
app.disableHardwareAcceleration();
const timer = setTimeout(() => { console.error("HTML preview test timed out"); app.exit(1); }, 15000);
app.whenReady().then(async () => {
	const parentSession = session.fromPartition("test-" + randomUUID());
	parentSession.enableNetworkEmulation({ offline: true });
	const parent = new BrowserWindow({ show: false, webPreferences: { session: parentSession } });
	let shown = Promise.withResolvers();
	function HiddenPreview(options) {
		assert.equal(options.show, false);
		const window = new BrowserWindow(options);
		window.show = () => shown.resolve(window);
		return window;
	}
	const previews = createHtmlPreviews({ BrowserWindow: HiddenPreview, session });
	const ticket = randomUUID();
	const html = '<!doctype html><title>Slider</title><style>output { font-size: 24px; }</style>' +
		'<input type="range" value="3"><output></output><script>' +
		'const slider = document.querySelector("input");' +
		'slider.oninput = () => document.querySelector("output").textContent = slider.value;' +
		'slider.oninput();</script>';
	const finished = previews.open(parent, ticket, "演示.html", html);
	const preview = await Promise.race([shown.promise, finished.then(() => assert.fail("Preview closed early"))]);
	assert.equal(preview.isVisible(), false);
	assert.equal(preview.title, "DSH 交互预览 · 演示.html");
	const content = preview.webContents;
	assert.notEqual(content.session, parentSession);
	assert.equal(content.session.isPersistent(), false);
	assert.deepEqual(await content.executeJavaScript('(() => {' +
		'const output = document.querySelector("output"), before = output.textContent;' +
		'const input = document.querySelector("input"); input.value = "8"; input.dispatchEvent(new Event("input"));' +
		'return [before, output.textContent, getComputedStyle(output).fontSize, self.origin, typeof window.lh, typeof require];' +
		'})()'), ["3", "8", "24px", "null", "undefined", "undefined"]);
	previews.close(parent, ticket);
	await finished;
	assert.ok(preview.isDestroyed());
	shown = Promise.withResolvers();
	const second = previews.open(parent, randomUUID(), "演示二.htm", html);
	const next = await Promise.race([shown.promise, second.then(() => assert.fail("Second preview closed early"))]);
	previews.close(parent, ticket);
	assert.ok(!next.isDestroyed());
	parent.destroy();
	await second;
	assert.ok(next.isDestroyed());
	clearTimeout(timer);
	console.log("PASS offline HTML slider, opaque origin, hidden Electron windows, ticket and owner cleanup");
	app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
