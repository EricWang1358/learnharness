import assert from "node:assert/strict";
import test from "node:test";
import { planLongImage, splitLongImage } from "../dsh-plugin/src/long-image.js";
import { ClipboardImageDraft, imageCount, IMAGE_COUNT_NOTICE } from "../components/clipboard-images.ts";

test("the stable desktop uses the full area budget with ordered overlap and no lost rows", () => {
	const panels = planLongImage(960, 12000);
	assert.deepEqual(panels.map(panel => [panel.y, panel.width, panel.height, panel.outputWidth, panel.outputHeight]),
		[[0, 960, 4040, 960, 4040], [3980, 960, 4040, 960, 4040], [7960, 960, 4040, 960, 4040]]);
	for (const [width, height] of [[960, 12000], [320, 65535], [2400, 6600], [1440, 42000]] as const) {
		for (const maxParts of [2, 5, 20, 999]) for (const maxDimension of [2000, 8192]) {
			const plan = planLongImage(width, height, { maxParts, maxDimension });
			assert.ok(plan.length >= 2 && plan.length <= Math.min(maxParts, 20));
			let end = 0;
			for (const panel of plan) {
				assert.equal(panel.width, width);
				assert.ok(panel.y < end || (panel.y === 0 && end === 0));
				assert.ok(panel.y + panel.height > end);
				end = panel.y + panel.height;
				assert.ok(panel.outputHeight <= maxDimension && panel.outputWidth <= maxDimension);
				assert.ok(panel.outputWidth * panel.outputHeight <= 2048 ** 2);
				assert.ok(panel.outputWidth <= panel.width && panel.outputHeight <= panel.height);
			}
			assert.equal(end, height);
		}
	}
});

test("ordinary images, invalid dimensions and single remaining slots never offer a split", async () => {
	for (const [w, h] of [[1920, 1080], [1080, 1920], [0, 100], [1, Infinity], [100, 65536], [2000, 33000]] as const)
		assert.deepEqual(planLongImage(w, h), []);
	assert.deepEqual(planLongImage(960, 12000, { maxParts: 1 }), []);
	assert.deepEqual(planLongImage(960, 12000, { maxPixels: 0 }), []);
	const aborted = AbortSignal.abort();
	await assert.rejects(splitLongImage(new File(["x"], "screen.png", { type: "image/png" }), { signal: aborted }), { name: "AbortError" });
	await assert.rejects(splitLongImage(new File(["x"], "moving.gif", { type: "image/gif" })), /Unsupported/);
});

const png = (name: string) => new File([name], name + ".png", { type: "image/png" });
const capture = (draft: ClipboardImageDraft) => draft.capture(() => {});
test("split is opt-in, reversible after the opening handoff, and acknowledged by captured edit", () => {
	const draft = new ClipboardImageDraft();
	const [first, original, last] = [png("before"), png("screen"), png("after")] as const;
	draft.add([first, original, last]);
	const unmodified = capture(draft);
	assert.deepEqual(unmodified.files, [first, original, last]);
	const parts = [png("top"), png("middle"), png("bottom")];
	assert.equal(draft.selectParts(draft.images[1]!, parts), undefined);
	assert.deepEqual(capture(draft).files, [first, ...parts, last]);
	assert.equal(draft.images[1]!.file, original);
	const destination = new ClipboardImageDraft();
	destination.add(draft.images);
	const submitted = capture(destination);
	assert.deepEqual(submitted.files, [first, ...parts, last]);
	assert.equal(destination.selectParts(destination.images[1]!), undefined);
	const newer = png("new");
	destination.add([newer]);
	submitted.accepted();
	assert.deepEqual(capture(destination).files, [original, newer]);
	unmodified.accepted();
	assert.deepEqual(capture(draft).files, parts);
	capture(draft).accepted();
	assert.equal(draft.images.length, 0);
});

test("an over-budget split never partially replaces a source or displaces a sibling", () => {
	const draft = new ClipboardImageDraft();
	const original = png("screen");
	draft.add([original, png("sibling")]);
	const image = draft.images[0]!;
	assert.equal(draft.selectParts(image, Array(20).fill(png("part"))), IMAGE_COUNT_NOTICE);
	assert.equal(imageCount(draft.images), 2);
	const oversized = new File(["x"], "large.png", { type: "image/png" });
	Object.defineProperty(oversized, "size", { value: 20 * 1024 * 1024 });
	assert.match(draft.selectParts(image, [png("top"), oversized])!, /too large/);
	assert.equal(draft.images[0]!.file, original);
	assert.equal(draft.images[0]!.parts, undefined);
	assert.equal(draft.selectParts(image, Array(19).fill(png("part"))), undefined);
	assert.equal(imageCount(draft.images), 20);
	assert.match(draft.selectParts(image)!, /no longer/);
	assert.equal(imageCount(draft.images), 20);
});
