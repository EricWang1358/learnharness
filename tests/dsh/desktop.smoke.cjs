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
	await answerCard(contents, allow);
	assert.ok(await complete);
}

async function answerCard(contents, allow) {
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
}

async function sendNative(contents, text) {
	await until(() => contents.executeJavaScript(`(() => {
		const editor = document.querySelector('[data-composer-input][contenteditable="true"]');
		if (!editor || document.querySelector('[data-approval-key]')) return false;
		editor.focus();
		return true;
	})()`), "native editor");
	await contents.insertText(text);
	await until(() => contents.executeJavaScript(`(() => {
		const button = document.querySelector('[data-composer-seat] button[aria-label="发送消息"]:not(:disabled),[data-composer-seat] button[aria-label="Send message"]:not(:disabled)');
		button?.click();
		return !!button;
	})()`), "native send");
}

async function checkNativeFork(lesson, contents, chatId) {
	await until(() => contents.executeJavaScript("document.body.innerText.includes('Approved example')"), "native prior reply");
	await sendNative(contents, "Native pending");
	await until(() => contents.executeJavaScript("!!document.querySelector('[data-approval-key]')"), "native waiting");
	console.log("DSH smoke: native waiting");
	const branched = await lesson.webContents.executeJavaScript(`(async () => {
		const ack = await fetch("/api/chat", {
			method: "POST", headers: { "Content-Type": "application/json", "x-lh-view": "lesson" },
			body: JSON.stringify({ chatId: "${chatId}", input: { type: "text", text: "Independent input" } }),
		});
		const child = ack.headers.get("x-lh-fork");
		if (!ack.ok || !child || child === "${chatId}") return false;
		await (await fetch("/api/chats/" + child + "/stream")).text();
		const record = await (await fetch("/api/chats/" + child)).json();
		return record.messages.at(-1)?.content[0]?.text === "Independent reply";
	})()`);
	assert.ok(branched);
	await answerCard(contents, false);
	await until(() => contents.executeJavaScript("document.body.innerText.includes('Native finished')"), "native settled");
	await until(() => lesson.webContents.executeJavaScript(`(async () => {
		const record = await (await fetch("/api/chats/${chatId}")).json();
		const text = JSON.stringify(record.messages);
		return text.split("Native pending").length === 2 && text.split("Native finished").length === 2
			&& record.turns.length === 4 && !text.includes("Independent input") && !text.includes("237 * 183");
	})()`), "classroom native history");
}

async function checkNativeSkip(lesson, contents, chatId) {
	const quiz = await lesson.webContents.executeJavaScript(`(async () => {
		const ack = await fetch("/api/chat", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: "${chatId}", input: { type: "text", text: "Ask a quiz" } }),
		});
		if (!ack.ok) return false;
		await (await fetch("/api/chats/${chatId}/stream")).text();
		const { messages } = await (await fetch("/api/chats/${chatId}")).json();
		return messages.at(-1)?.content.some(part => part.type === "toolCall" && part.name === "probe");
	})()`);
	assert.ok(quiz, "expected a pending classroom quiz");
	await sendNative(contents, "Switch topic");
	await until(() => lesson.webContents.executeJavaScript(`(async () => {
		const { messages } = await (await fetch("/api/chats/${chatId}")).json();
		const [skip, input, reply] = messages.slice(-3);
		return skip?.role === "toolResult" && skip.details?.dismissed === true
			&& input?.content === "Switch topic" && reply?.content[0]?.text === "Topic switched";
	})()`), "native dismissal");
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
			await checkNativeFork(lesson, contents, chatId);
			await checkNativeSkip(lesson, contents, chatId);
			await until(() => contents.executeJavaScript(`(() => {
				const plugins = document.querySelector('button[aria-label="插件"],button[aria-label="Plugins"]');
				plugins?.click();
				return !!plugins;
			})()`), "plugin manager");
			await until(() => contents.executeJavaScript(
				"/已安装插件|内置插件配置|Installed plugins|Built-in plugin settings/i.test(document.body.innerText)"
			), "plugin list");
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
