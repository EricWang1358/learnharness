import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { TracingBeam } from "../components/ui-effects/primitives.tsx";

test("the reading beam has independent stops and no grading colors or halo", t => {
	const before = Object.getOwnPropertyDescriptor(globalThis, "React");
	Object.defineProperty(globalThis, "React", { configurable: true, value: React });
	t.after(() => {
		if (before) Object.defineProperty(globalThis, "React", before);
		else Reflect.deleteProperty(globalThis, "React");
	});
	const render = (active: boolean) => renderToStaticMarkup(<TracingBeam active={active} progress={0.6} />);
	assert.equal(render(false), "");
	const markup = render(true);
	const { document } = parseHTML(markup);
	assert.deepEqual([...document.querySelectorAll("stop")].map(el =>
		[el.getAttribute("offset"), el.getAttribute("stop-color")]), [
		["0%", "var(--lh-trace-start)"],
		["50%", "var(--lh-trace-middle)"],
		["100%", "var(--lh-trace-end)"],
	]);
	assert.doesNotMatch(markup, /--lh-(?:warning|success|accent)|box-shadow/);
	assert.match(markup, /border-color:var\(--lh-trace-end\)/);
	assert.equal(document.querySelector("[data-lh-decorative-fx]")?.getAttribute("aria-hidden"), "true");
});
