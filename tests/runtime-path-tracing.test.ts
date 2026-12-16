/** Source guard for the experimentally verified Turbopack privacy boundary.
 * Path producers can trace data even without reads, and a later join can
 * reintroduce assets despite an upstream opt-out. Actual deployment behavior
 * is checked by the production payload guard and source-free smoke.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import ts from "typescript";

function paths(relative: string, directJoin = false) {
	const text = fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
	const file = ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true);
	const calls: ts.CallExpression[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node)) {
			const target = node.expression;
			if ((ts.isPropertyAccessExpression(target) && target.expression.getText(file) === "path"
				&& ["join", "resolve"].includes(target.name.text)) ||
				(directJoin && ts.isIdentifier(target) && target.text === "join")) calls.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	const ignored = (call: ts.CallExpression) => /\/\*\s*turbopackIgnore:\s*true\s*\*\//.test(
		text.slice(call.expression.end, call.arguments[0]!.getStart(file)),
	);
	return { file, calls, ignored };
}

test("config opts out each mutable path producer, retaining the shipped prompt asset", () => {
	const { file, calls, ignored } = paths("config.ts");
	const prompt = calls.filter(call => ts.isPropertyAssignment(call.parent) && call.parent.name.getText(file) === "teacherPrompt");
	assert.equal(prompt.length, 1);
	assert.equal(ignored(prompt[0]!), false, "the built-in teacher prompt must remain traceable");
	const mutable = calls.filter(call => !prompt.includes(call));
	assert.ok(mutable.length > 0);
	for (const call of mutable) assert.ok(ignored(call), `Runtime path must not ship: ${call.getText(file)}`);
});

test("selected/imported custom theme filenames never become deployment assets", () => {
	const { file, calls, ignored } = paths("src/store/themes.ts");
	assert.equal(calls.length, 1);
	assert.ok(ignored(calls[0]!), `Runtime theme path must not ship: ${calls[0]!.getText(file)}`);
});

test("plugin runtime and background capture paths never become deployment assets", () => {
	for (const relative of ["src/server/plugins.ts", "src/agent/background-capture.ts"]) {
		const { file, calls, ignored } = paths(relative);
		const runtime = calls;
		assert.equal(runtime.length, relative === "src/server/plugins.ts" ? 5 : 2);
		for (const call of runtime) assert.ok(ignored(call), `Runtime path must not ship: ${call.getText(file)}`);
	}
});

test("independent plugin-data and provider-debug filename producers retain their opt-outs", () => {
	for (const [relative, matches, count] of [
		["src/store/plugin-data-paths.ts", (_call: ts.CallExpression) => true, 3],
		["src/store/plugin-task-records.ts", (call: ts.CallExpression) => call.arguments.length === 2 && ts.isStringLiteral(call.arguments[1]!) && call.arguments[1]!.text === "tasks", 2],
		["src/server/plugin-inference.ts", (call: ts.CallExpression) => call.arguments.length === 2 && ts.isStringLiteral(call.arguments[1]!) && call.arguments[1]!.text === "usage.jsonl", 1],
		["src/agent/provider-events.ts", (call: ts.CallExpression, file: ts.SourceFile) => call.arguments[0]?.getText(file) === "providerEventsDir.current", 1],
		["src/agent/tools/pdf-read.ts", (call: ts.CallExpression, file: ts.SourceFile) => call.arguments[0]?.getText(file) === "dir", 3],
	] as const) {
		const { file, calls, ignored } = paths(relative);
		const matched = calls.filter(call => matches(call, file));
		assert.equal(matched.length, count, `${relative}: expected independently traced runtime producers`);
		for (const call of matched) assert.ok(ignored(call), `${relative}: runtime data must not be traced`);
	}
});

test("headless browser-service spawn keeps its turbopackIgnore opt-out", () => {
	const text = fs.readFileSync(new URL("../src/agent/subagents/headless.ts", import.meta.url), "utf8");
	const file = ts.createSourceFile("src/agent/subagents/headless.ts", text, ts.ScriptTarget.Latest, true);
	const spawns: ts.CallExpression[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "spawn") spawns.push(node);
		ts.forEachChild(node, visit);
	};
	visit(file);
	assert.equal(spawns.length, 1);
	assert.match(text.slice(spawns[0]!.expression.end, spawns[0]!.arguments[0]!.getStart(file)), /\/\*\s*turbopackIgnore:\s*true\s*\*\//);
});

test("legacy first-run's user-selected source cannot widen the archive route's deployment trace", () => {
	// Next 16.4.6 reports the dynamic join in snapshot as a whole-project
	// trace through /api/legacy-archive, even though GET never invokes it.
	const { file, calls, ignored } = paths("src/server/legacy-first-run-import.ts", true);
	const source = calls.filter(call => call.arguments.length === 2 &&
		call.arguments[0]!.getText(file) === "root" && call.arguments[1]!.getText(file) === "child");
	assert.equal(source.length, 1);
	assert.ok(ignored(source[0]!), "the selected location is runtime data, not a deployable root");
});

test("the private DSH canonical root does not package unrelated dsh directories", () => {
	const { file, calls, ignored } = paths("src/server/dsh-runtime.ts", true);
	const root = calls.filter(call => call.arguments.length === 2 && call.arguments[0]!.getText(file) === "PATHS.data" &&
		ts.isStringLiteral(call.arguments[1]!) && call.arguments[1]!.text === "dsh");
	assert.equal(root.length, 1);
	const canonical = root[0]!.parent;
	assert.ok(ts.isCallExpression(canonical) && canonical.expression.getText(file) === "realpathSync");
	assert.ok(ignored(root[0]!), "the runtime root must not trace tests/dsh or runtime/dsh");
});

test("the archive trace removes only its redundant route source", () => {
	const text = fs.readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
	const config = ts.createSourceFile("next.config.ts", text, ts.ScriptTarget.Latest, true);
	const exclusions: ts.PropertyAssignment[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "outputFileTracingExcludes")
			exclusions.push(node);
		ts.forEachChild(node, visit);
	};
	visit(config);
	assert.equal(exclusions.length, 1);
	const byRoute = exclusions[0]!.initializer;
	assert.ok(ts.isObjectLiteralExpression(byRoute));
	const route = byRoute.properties.filter((entry): entry is ts.PropertyAssignment =>
		ts.isPropertyAssignment(entry) && ts.isStringLiteral(entry.name) && entry.name.text === "/api/legacy-archive");
	assert.equal(route.length, 1);
	const source = route[0]!.initializer;
	assert.ok(ts.isArrayLiteralExpression(source));
	assert.equal(source.elements.length, 1);
	const [entry] = source.elements;
	assert.ok(entry && ts.isStringLiteral(entry));
	assert.equal(entry.text, "./app/api/legacy-archive/route.ts");
});
