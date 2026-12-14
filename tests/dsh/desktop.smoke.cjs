"use strict";

// Run under Electron against the curated standalone build. Both windows and
// the server use a disposable profile, including the shared skill directory.
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { app, BrowserWindow, Menu, dialog } = require("electron");

const root = process.env.LH_DSH_TEST_HOME;
assert.ok(root);
app.setPath("userData", root);
app.setPath("sessionData", root);
Object.defineProperty(process, "resourcesPath", { value: root });
process.env.LH_DSH_BUNDLED = "1";
process.env.DSH_AGENTS_HOME = join(root, "agents");
process.env.DSH_TELEMETRY_DISABLED = "1";
delete process.env.LH_DEV_URL;

let failure = false;
dialog.showErrorBox = () => { failure = true; };
// Exercise the actual windows without surfacing a test session on the desktop.
BrowserWindow.prototype.show = function () {};
BrowserWindow.prototype.focus = function () {};

async function until(check, label) {
	for (let i = 0; i < 300 && !failure; i++) {
		const value = await check();
		if (value) return value;
		await wait(150);
	}
	console.log("DSH smoke: timeout at " + label);
	throw new Error(label);
}

async function checkApproval(lesson, contents, chatId, allow) {
	const complete = lesson.webContents.executeJavaScript(`(async () => {
		const ack = await fetch("/api/chat", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: "${chatId}", input: { type: "text", text: "Test arithmetic ${allow}" } }),
		});
		if (!ack.ok) return false;
		await (await fetch("/api/chats/${chatId}/stream")).text();
		const record = await (await fetch("/api/chats/${chatId}")).json();
		return record.messages.at(-1)?.content[0]?.text === "${allow ? "Approved" : "Rejected"} example";
	})()`);
	const labels = allow ? ["允许一次", "Allow once"] : ["拒绝", "Reject"];
	await until(() => contents.executeJavaScript(`(() => {
		const card = document.querySelector('[data-approval-key]');
		if (!card?.textContent.includes("237 * 183")) return false;
		const button = Array.from(card.querySelectorAll("button")).find(b =>
			${JSON.stringify(labels)}.includes(b.innerText.trim()));
		if (!button || button.disabled) return false;
		button.click();
		return true;
	})()`), allow ? "native allow" : "native reject");
	assert.ok(await complete);
}

async function verify() {
	require("../../electron/main.cjs");
	const lesson = await until(() => BrowserWindow.getAllWindows()[0], "classroom boot");
	await until(() => lesson.webContents.getURL() && !lesson.webContents.isLoading(), "classroom render");
	const chatId = await lesson.webContents.executeJavaScript(`(async () => {
		const post = (url, body) => fetch(url, {
			method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
		});
		const { id } = await (await post("/api/chats", { title: "Shared lesson" })).json();
		const ack = await post("/api/chat", { chatId: id, input: { type: "text", text: "Shared lesson example" } });
		if (!ack.ok) throw new Error("Classroom send failed");
		await (await fetch("/api/chats/" + id + "/stream")).text();
		return id;
	})()`);
	console.log("DSH smoke: classroom sent");
	assert.match(chatId, /^[a-zA-Z0-9_-]+$/);
	const menu = Menu.getApplicationMenu().items.find(item => item.label === "View");
	const entry = menu.submenu.items.find(item => item.label === "Open DSH");
	assert.ok(entry, "missing DSH menu item");
	let origin;
	for (let attempt = 0; attempt < 2; attempt++) {
		await Promise.all([entry.click(), entry.click()]);
		const native = await until(() => BrowserWindow.getAllWindows().find(win => win !== lesson), "native window");
		const contents = native.webContents;
		console.log("DSH smoke: opened window");
		assert.ok(contents.session !== lesson.webContents.session);
		native.setSize(1440, 900);
		contents.setBackgroundThrottling(false);
		await until(() => contents.executeJavaScript(`(() => {
			const welcome = document.querySelector('[role="dialog"] button');
			if (welcome && /^(继续|Continue)$/.test(welcome.innerText.trim())) welcome.click();
			document.querySelector('[data-row-key^="workspace:"][aria-expanded="false"]')?.click();
			const row = document.querySelector('[data-row-key="session:${chatId}"]');
			row?.click();
			return !!row;
		})()`), "native sidebar");
		await until(async () => !contents.isLoading() && contents.executeJavaScript(
			"document.body.innerText.includes('Shared lesson example') && document.body.innerText.includes('Shared classroom answer')"
		), "native lesson");
		const url = new URL(contents.getURL());
		assert.ok(url.hostname === "127.0.0.1" && !url.search);
		assert.ok(!origin || origin === url.origin);
		origin = url.origin;
		await entry.click();
		assert.equal(BrowserWindow.getAllWindows().length, 2);
		if (attempt === 1) {
			await checkApproval(lesson, contents, chatId, false);
			await checkApproval(lesson, contents, chatId, true);
		}
		native.destroy();
		assert.ok(!lesson.isDestroyed());
	}
	console.log("DSH smoke: passed");
}

verify().then(() => app.quit(), error => {
	// A failed navigation error may contain a URL.
	console.error("DSH desktop smoke failed", error.name, error.stack?.split("\n").find(line => line.includes("desktop.smoke.cjs:")));
	process.exitCode = 1;
	app.quit();
});
