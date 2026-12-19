import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { act } from "react";
import { HtmlPreview } from "../components/dsh/html-preview.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const filename = "函数图像.html";
const html = "<title>Plot</title><script>document.title = 'Interactive'</script>";
const view = (revision = 1) => <HtmlPreview key={revision} filename={filename} html={html + revision} />;

async function fixture(t: TestContext, mode: "desktop" | "legacy" | "web" = "desktop") {
	const opened: { ticket: string; name: string; source: string; done: PromiseWithResolvers<void> }[] = [];
	const closed: string[] = [];
	const bridge = {
		platform: "win32",
		openHtmlPreview(ticket: string, name: string, source: string) {
			const done = Promise.withResolvers<void>();
			opened.push({ ticket, name, source, done });
			return done.promise;
		},
		async closeHtmlPreview(ticket: string) { closed.push(ticket); },
	};
	const f = await mountPluginChrome({ activate() {} }, view(), {
		strictMode: true,
		prepareDom({ window }) {
			const previous = Object.getOwnPropertyDescriptor(window, "lh");
			const value = mode === "web" ? undefined : mode === "legacy" ? { platform: "win32" } : bridge;
			Object.defineProperty(window, "lh", { configurable: true, value });
			return () => {
				if (previous) Object.defineProperty(window, "lh", previous);
				else Reflect.deleteProperty(window, "lh");
			};
		},
	});
	t.after(f.close);
	const query = (selector: string) => f.document.querySelector<HTMLElement>(selector);
	const control = (verb: "start" | "stop") => {
		const button = query(`[data-testid="${verb}-html-preview"]`);
		assert.ok(button, verb + " control missing");
		return button;
	};
	const staticOnly = (revision = 1) => {
		assert.equal(f.document.querySelectorAll("iframe").length, 1);
		assert.ok(!query('[role="dialog"]'));
		const frame = query("iframe")!;
		assert.equal(frame.getAttribute("sandbox"), "");
		assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");
		const content = frame.getAttribute("srcdoc")!;
		assert.match(content, /script-src 'none'/);
		assert.match(content, /connect-src 'none'/);
		assert.ok(content.endsWith(html + revision));
		assert.equal(query("pre")?.textContent, html + revision);
		assert.ok(!query("script"));
	};
	return { ...f, opened, closed, query, control, staticOnly,
		start: () => f.click(control("start")), stop: () => f.click(control("stop")) };
}

test("HTML remains static until one explicit launch, and stop addresses only the active native ticket", async t => {
	const f = await fixture(t);
	f.staticOnly();
	assert.equal(f.opened.length, 0);
	const start = f.control("start");
	await act(async () => { start.click(); start.click(); });
	assert.equal(f.opened.length, 1);
	const first = f.opened[0]!;
	assert.ok(first.ticket);
	assert.equal(first.name, filename);
	assert.equal(first.source, html + "1");
	f.staticOnly();
	await f.stop();
	assert.deepEqual(f.closed, [first.ticket]);
	await act(async () => first.done.resolve());
	f.staticOnly();
	await f.start();
	assert.notEqual(f.opened[1]!.ticket, first.ticket);
	// The learner can also close the native window directly.
	await act(async () => f.opened[1]!.done.resolve());
	await f.render(null);
	assert.deepEqual(f.closed, [first.ticket]);
});

test("revision changes and unmount close each preview without carrying approval or late errors forward", async t => {
	const f = await fixture(t);
	await f.start();
	const first = f.opened[0]!;
	await f.render(view(2));
	assert.deepEqual(f.closed, [first.ticket]);
	assert.equal(f.opened.length, 1);
	f.staticOnly(2);
	await f.start();
	const second = f.opened[1]!;
	assert.notEqual(first.ticket, second.ticket);
	assert.equal(second.source, html + "2");
	await act(async () => first.done.reject(new Error("Old preview refused")));
	assert.ok(!f.query('[role="alert"]'));
	f.control("stop");
	await f.render(null);
	assert.deepEqual(f.closed, [first.ticket, second.ticket]);
	await act(async () => second.done.resolve());
});

for (const mode of ["legacy", "desktop"] as const) {
	test(`${mode} host failures never fall back to an interactive web frame`, async t => {
		const f = await fixture(t, mode);
		await f.start();
		if (mode === "desktop") await act(async () => f.opened[0]!.done.reject(new Error("Refused")));
		assert.ok(f.query('[role="alert"]'));
		f.staticOnly();
		f.control("start");
	});
}

test("only an explicit web launch enables inline scripts inside a separate opaque sandbox", async t => {
	const f = await fixture(t, "web");
	f.staticOnly();
	await f.start();
	const frame = f.query('[role="dialog"] iframe');
	assert.ok(frame);
	assert.equal(frame.getAttribute("sandbox"), "allow-scripts");
	assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");
	assert.match(frame.getAttribute("allow")!, /camera 'none'.*microphone 'none'/);
	assert.match(frame.getAttribute("srcdoc")!, /connect-src 'none'.*script-src 'unsafe-inline'/);
	assert.ok(f.document.activeElement === f.control("stop"));
	await f.stop();
	assert.equal(frame.isConnected, false);
	f.staticOnly();
});
