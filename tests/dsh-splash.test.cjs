"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { openSplash, splashURL, PAINT_GRACE_MS, READY_LIMIT_MS } = require("../electron/dsh-splash.cjs");

function harness(t, { loadFails = false, reducedMotion = false } = {}) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const trace = [];
	const app = Object.assign(new EventEmitter(), { quit() { trace.push("quit"); app.emit("before-quit"); } });
	class FakeWindow extends EventEmitter {
		constructor(options) {
			super();
			this.options = options;
			this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: handler => { this.openHandler = handler; } });
		}
		isDestroyed() { return !!this.destroyed; }
		show() { trace.push(this.name + " shown"); }
		hide() { trace.push(this.name + " hidden"); }
		destroy() { this.destroyed = true; trace.push(this.name + " destroyed"); this.emit("closed"); }
		loadURL(url) { this.url = url; return loadFails ? Promise.reject(new Error("synthetic")) : Promise.resolve(); }
	}
	const splash = openSplash({ app, BrowserWindow: FakeWindow, reducedMotion, colors: { color: "#faf9f5", symbolColor: "#1a1a1a" }, log: line => trace.push(line) });
	const native = splash.window;
	native.name = "splash";
	const classroom = Object.assign(new FakeWindow({}), { name: "classroom" });
	return { trace, app, splash, native, classroom };
}

test("the splash is a local, script-free, untrusted window that cannot navigate", t => {
	const { native } = harness(t);
	const { webPreferences } = native.options;
	assert.deepEqual(webPreferences, { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false });
	assert.equal(native.options.show, false);
	assert.equal(native.options.backgroundColor, "#faf9f5");
	assert.deepEqual(native.openHandler(), { action: "deny" });
	const navigation = { preventDefault() { this.prevented = true; } };
	native.webContents.emit("will-navigate", navigation);
	assert.equal(navigation.prevented, true);
	const html = decodeURIComponent(native.url.replace(/^data:text\/html;charset=utf-8,/, ""));
	assert.match(html, /default-src 'none'; style-src 'unsafe-inline'/);
	assert.doesNotMatch(html, /<script|https?:|url\(/i);
	assert.match(html, /background: #faf9f5; color: #1a1a1a;/);
});

test("stationary letters brighten once from right to left in 1400ms, static for reduced motion", () => {
	const html = decodeURIComponent(splashURL({ color: "#141414", symbolColor: "#e5e5e5" }).split(",")[1]);
	const steps = [...html.matchAll(/--step:(\d+)">([^<]+)</g)].map(([, step, letter]) => [letter, Number(step)]);
	assert.equal(steps.map(([letter]) => letter).join(""), "LearnHarness×DSH");
	steps.forEach(([, step], i) => assert.equal(step, steps.length - 1 - i));
	assert.doesNotMatch(html, /filter:|blur\(|transform:|translate|scale\(/);
	assert.match(html, /from \{ opacity: \.52; \}/);
	const [, duration] = html.match(/animation: reveal (\d+)ms/);
	const [, stagger] = html.match(/var\(--step\) \* (\d+)ms/);
	assert.equal(Math.max(...steps.map(([, step]) => step)) * Number(stagger) + Number(duration), 1400);
	assert.doesNotMatch(html, /infinite|alternate/);
	// The animation exists only inside the no-preference query.
	assert.ok(html.indexOf("@media (prefers-reduced-motion: no-preference)") < html.indexOf("animation:"));
	assert.match(html, /aria-label="LearnHarness × DSH"/);
});

test("a fast classroom waits for the whole sweep and 200ms of still text from first show", t => {
	const { trace, splash, native, classroom } = harness(t);
	native.emit("ready-to-show");
	splash.attach(classroom);
	splash.onAppearance({});
	classroom.emit("ready-to-show");
	assert.deepEqual(trace, ["splash shown"]);
	splash.onAppearance(classroom.webContents);
	t.mock.timers.tick(1400);
	assert.deepEqual(trace, ["splash shown"]);
	splash.onAppearance(classroom.webContents);
	t.mock.timers.tick(199);
	assert.deepEqual(trace, ["splash shown"]);
	t.mock.timers.tick(1);
	assert.deepEqual(trace, ["splash shown", "classroom shown", "splash destroyed"]);
	assert.equal(splash.window, null);
	t.mock.timers.tick(READY_LIMIT_MS);
	assert.equal(trace.length, 3, "no late second handoff");
});

test("slow classroom: no extra delay after the sweep, and mount can precede paint", t => {
	const { trace, splash, native, classroom } = harness(t);
	native.emit("ready-to-show");
	t.mock.timers.tick(2400);
	splash.attach(classroom);
	splash.onAppearance(classroom.webContents);
	assert.deepEqual(trace, ["splash shown"]);
	classroom.emit("ready-to-show");
	assert.deepEqual(trace, ["splash shown", "classroom shown", "splash destroyed"]);
});

test("reduced motion never adds an artificial pause", t => {
	const { trace, splash, native, classroom } = harness(t, { reducedMotion: true });
	native.emit("ready-to-show");
	splash.attach(classroom);
	classroom.emit("ready-to-show");
	splash.onAppearance(classroom.webContents);
	assert.deepEqual(trace, ["splash shown", "classroom shown", "splash destroyed"]);
});

test("a failed splash releases a ready classroom without waiting or a second reveal", t => {
	const { trace, splash, native, classroom } = harness(t);
	native.emit("ready-to-show");
	splash.attach(classroom);
	classroom.emit("ready-to-show");
	splash.onAppearance(classroom.webContents);
	native.webContents.emit("render-process-gone");
	assert.deepEqual(trace.slice(-2), ["classroom shown", "splash destroyed"]);
	t.mock.timers.tick(READY_LIMIT_MS);
	assert.equal(trace.filter(event => event === "classroom shown").length, 1);
});

test("a painted page that never mounts is shown after the short grace, not the full limit", t => {
	const { trace, splash, classroom } = harness(t);
	splash.attach(classroom);
	classroom.emit("ready-to-show");
	t.mock.timers.tick(PAINT_GRACE_MS - 1);
	assert.equal(trace.includes("classroom shown"), false);
	t.mock.timers.tick(1);
	assert.deepEqual(trace.slice(-2), ["classroom shown", "splash destroyed"]);
});

test("a classroom that never paints or whose renderer is gone is never hidden indefinitely", async t => {
	await t.test("never paints", t => {
		const { trace, splash, classroom } = harness(t);
		splash.attach(classroom);
		t.mock.timers.tick(READY_LIMIT_MS - 1);
		assert.equal(trace.includes("classroom shown"), false);
		t.mock.timers.tick(1);
		assert.deepEqual(trace.slice(-2), ["classroom shown", "splash destroyed"]);
	});
	await t.test("renderer gone", t => {
		const { trace, splash, classroom } = harness(t);
		splash.attach(classroom);
		classroom.webContents.emit("render-process-gone");
		assert.deepEqual(trace.slice(-2), ["classroom shown", "splash destroyed"]);
	});
});

test("closing the splash cancels startup, while finishing it does not quit", t => {
	const cancelled = harness(t);
	cancelled.native.destroy();
	assert.deepEqual(cancelled.trace, ["splash destroyed", "quit"]);
	assert.equal(cancelled.splash.window, null);
	t.mock.timers.reset();
	const finished = harness(t);
	finished.splash.finish();
	finished.splash.finish();
	assert.deepEqual(finished.trace, ["splash destroyed"]);
	assert.equal(finished.app.listenerCount("before-quit"), 0);
});

test("an unavailable splash stays hidden and is not offered to a second launch", async t => {
	const { trace, splash, native } = harness(t, { loadFails: true });
	await new Promise(setImmediate);
	native.emit("ready-to-show");
	assert.deepEqual(trace, ["DSH splash unavailable", "splash hidden"]);
	assert.equal(splash.window, null);
});
