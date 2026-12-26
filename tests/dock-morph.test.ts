import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDockMorph, createDockWidthMorph, moveTranscript, naturalDockHeight, questionScrollOrigin } from "../components/dock-morph.ts";

// Deterministic CSS/WAAPI geometry seam; browser frame verification is separate.
function scaleY(frame: Keyframe) {
	return Number(String(frame.transform).match(/scaleY\(([^)]+)\)/)?.[1] ?? 1);
}

function assertFold(frames: Keyframe[], from: number, to: number) {
	assert.equal(frames.length, 2);
	for (const [index, expected] of [from, to].entries()) {
		const frame = frames[index]!;
		assert.deepEqual(Object.keys(frame), ["transform"]);
		const translation = Number(String(frame.transform).match(/translateY\(([^)]+)px\)/)?.[1]);
		const height = to * scaleY(frame);
		assert.ok(Math.abs(height - expected) < 0.001);
		assert.ok(Math.abs(translation + height / 2 - to / 2) < 0.001, "bottom stays pinned");
	}
}

function fixture() {
	let timeline = 0;
	let natural = 44;
	let visibleScale = 1;
	let lastTarget = 44;
	let cap = Infinity;
	let failMeasurement = false;
	const properties = new Map<string, { value: string; priority: string }>();
	const style = {
		getPropertyValue: (name: string) => properties.get(name)?.value ?? "",
		getPropertyPriority: (name: string) => properties.get(name)?.priority ?? "",
		setProperty: (name: string, value: string, priority = "") => { properties.set(name, { value, priority }); },
		removeProperty: (name: string) => { properties.delete(name); },
	};
	const animations: ReturnType<typeof makeAnimation>[] = [];
	function makeAnimation(frames: Keyframe[], options: KeyframeAnimationOptions) {
		const animation = {
			frames, duration: options.duration, currentTime: 0 as number | null,
			playState: "running", pending: false, cancelled: false, retargets: 0,
			effect: {
				setKeyframes(next: Keyframe[]) { animation.frames = next; animation.retargets++; lastTarget = Math.min(natural, cap); visibleScale = scaleY(next[0]!); },
				updateTiming(timing: OptionalEffectTiming) {
					animation.duration = timing.duration;
					// Model the transient finish hazard of shrinking duration before
					// resetting currentTime (including a 90ms -> 30ms retarget).
					if (typeof timing.duration === "number" && animation.currentTime !== null && animation.currentTime >= timing.duration) animation.playState = "finished";
				},
			},
			cancel() { this.cancelled = true; this.playState = "idle"; },
		};
		return animation;
	}
	const shell = {
		style,
		getBoundingClientRect() {
			if (failMeasurement) throw new Error("layout failed");
			const bypass = style.getPropertyValue("transform") === "none" && style.getPropertyPriority("transform") === "important";
			const active = animations.at(-1);
			return { height: Math.min(natural, cap) * (bypass || !active || active.playState === "idle" || active.playState === "finished" ? 1 : visibleScale) };
		},
		animate(frames: Keyframe[], options: KeyframeAnimationOptions) {
			const animation = makeAnimation(frames, options);
			animations.push(animation);
			lastTarget = Math.min(natural, cap);
			visibleScale = scaleY(frames[0]!);
			return animation;
		},
		// A height owner must not enumerate/cancel unrelated shell animations.
		getAnimations() { throw new Error("unrelated animations are not ours"); },
	} as unknown as HTMLElement;
	const morph = createDockMorph();
	let reserves = 0;
	const layout = (key: string, opening: boolean) => morph.layout(shell, key, opening, () => { reserves++; });
	const start = () => {
		layout("question:false", false);
		natural = 211.78;
		layout("question:true", true);
		return animations.at(-1)!;
	};
	return {
		shell, style, morph, animations, layout, start,
		get reserves() { return reserves; },
		get timeline() { return timeline; },
		advance(ms: number) {
			timeline += ms;
			for (const animation of animations) {
				if (animation.playState !== "running" || animation.currentTime === null) continue;
				animation.currentTime += ms;
				if (animation.currentTime >= Number(animation.duration)) animation.playState = "finished";
			}
		},
		set natural(value: number) { natural = value; },
		set visible(value: number) { visibleScale = value / lastTarget; },
		set cap(value: number) { cap = value; },
		set failMeasurement(value: boolean) { failMeasurement = value; },
	};
}

describe("dock opening height retargeting", () => {
	it("retargets late CodeMirror geometry from the visible height on the SAME animation", () => {
		const f = fixture();
		const animation = f.start();
		assert.equal(animation.duration, 210);
		f.advance(10);
		f.visible = 88;
		f.natural = 357.56;
		f.morph.retarget("question:true");
		assert.equal(f.animations.length, 1);
		assertFold(animation.frames, 88, 357.56);
		assert.equal(animation.duration, 200);
		assert.equal(animation.currentTime, 0);
		assert.equal(animation.cancelled, false);
		assert.equal(f.style.getPropertyValue("transform"), "");
	});
	it("preserves the original fake-timeline completion across editor and 29.5px preparation status changes", () => {
		const f = fixture();
		const animation = f.start();
		const originalEnd = f.timeline + Number(animation.duration);
		f.advance(15);
		f.natural = 357.56; f.visible = 120;
		f.morph.retarget("question:true");
		assert.equal(animation.duration, 195);
		f.advance(30);
		f.natural = 387.06; f.visible = 290;
		f.morph.retarget("question:true");
		assertFold(animation.frames, 290, 387.06);
		assert.equal(f.timeline + Number(animation.duration), originalEnd);
		f.advance(15);
		f.natural = 357.56; f.visible = 330;
		f.morph.retarget("question:true");
		assert.equal(animation.duration, 150);
		assert.equal(f.timeline + Number(animation.duration), originalEnd);
		assert.equal(f.animations.at(-1), animation);
		assert.equal(f.animations.length, 1);
		f.advance(149);
		assert.equal(animation.playState, "running");
		f.advance(1);
		assert.equal(animation.playState, "finished");
		assert.equal(f.timeline, originalEnd);
	});
	it("resets time before shortening a late 90/210ms opening and stays running until the original deadline", () => {
		const f = fixture(); const animation = f.start();
		f.advance(90); f.natural = 357.56; f.visible = 205;
		f.morph.retarget("question:true");
		assert.equal(animation.duration, 120);
		assert.equal(animation.currentTime, 0);
		assert.equal(animation.playState, "running");
		assert.equal(90 + Number(animation.duration), 210);
		assertFold(animation.frames, 205, 357.56);
	});
	it("does not reset easing/time on identical targets or subpixel observer noise", () => {
		const f = fixture(); const animation = f.start();
		for (const target of [211.78, 212.2, 211.1]) {
			animation.currentTime = 20;
			f.visible = 130; f.natural = target;
			f.morph.retarget("question:true");
		}
		assert.equal(animation.retargets, 0);
		assert.equal(animation.duration, 210);
		assert.equal(animation.currentTime, 20);
	});
	it("keeps a pending start's full duration and the same animation without cancel/play", () => {
		const f = fixture(); const animation = f.start();
		animation.currentTime = null; animation.pending = true;
		f.advance(25); f.natural = 358;
		f.morph.retarget("question:true");
		assert.equal(animation.duration, 210);
		assert.equal(animation.currentTime, 0);
		assert.equal(animation.pending, true);
		assert.equal(animation.cancelled, false);
		assert.equal(f.animations.at(-1), animation);
		animation.pending = false;
		const startedAt = f.timeline;
		f.advance(209);
		assert.equal(animation.playState, "running");
		f.advance(1);
		assert.equal(animation.playState, "finished");
		assert.equal(f.timeline - startedAt, 210);
	});
	it("retargets a still-live animation when wall time advances but document animation time does not", t => {
		const f = fixture(); const animation = f.start();
		f.advance(30);
		t.mock.method(performance, "now", () => 100_000);
		f.natural = 358;
		f.morph.retarget("question:true");
		assert.equal(animation.duration, 180);
		assert.equal(f.timeline + Number(animation.duration), 210);
		assert.equal(f.animations.at(-1), animation);
		assert.equal(animation.cancelled, false);
	});
	for (const ending of ["finished", "idle", "elapsed-currentTime"] as const) {
		it(`never starts a second animation after ${ending}`, () => {
			const f = fixture(); const animation = f.start();
			f.natural = 358;
			if (ending === "elapsed-currentTime") animation.currentTime = 210;
			else animation.playState = ending;
			f.morph.retarget("question:true");
			assert.equal(animation.retargets, 0);
			assert.equal(f.animations.length, 1);
		});
	}
	it("keeps closing at 210ms and does not retarget it", () => {
		const f = fixture(); const opening = f.start();
		opening.playState = "finished";
		f.layout("question:true", true);
		f.natural = 44;
		f.layout("question:false", false);
		const closing = f.animations.at(-1)!;
		f.natural = 90; f.advance(10);
		f.morph.retarget("question:false");
		assert.equal(closing.retargets, 0);
		assert.equal(closing.duration, 210);
		assertFold(closing.frames, 211.78, 44);
	});
	it("leaves initial appearance and ordinary typing growth unanimated", () => {
		const f = fixture();
		f.natural = 350;
		f.layout("question:true", true);
		f.natural = 380;
		f.layout("question:true", true);
		f.morph.retarget("question:true");
		assert.equal(f.animations.length, 0);
		assert.equal(f.reserves, 2);
		f.natural = 44;
		f.layout("question:false", false);
		assertFold(f.animations.at(-1)!.frames, 380, 44);
	});
	it("does not reserve animated intermediate heights, but does reserve settled geometry", () => {
		const f = fixture(); const animation = f.start();
		assert.equal(f.reserves, 2);
		f.layout("question:true", true);
		assert.equal(f.reserves, 2);
		animation.playState = "finished";
		f.layout("question:true", true);
		assert.equal(f.reserves, 3);
	});
	it("uses the retargeted settled height for the next fold and retains warm reopen timing", () => {
		const f = fixture(); const opening = f.start();
		f.advance(10); f.natural = 358;
		f.morph.retarget("question:true");
		opening.playState = "finished";
		f.natural = 44; f.layout("question:false", false);
		assertFold(f.animations.at(-1)!.frames, 358, 44);
		f.animations.at(-1)!.playState = "finished";
		f.natural = 358; f.layout("question:true", true);
		assert.equal(f.animations.at(-1)!.duration, 210);
		assertFold(f.animations.at(-1)!.frames, 44, 358);
	});
	it("cancels only the owned height animation on replacement and rejects stale keys", () => {
		const f = fixture(); const opening = f.start();
		f.natural = 300; f.layout("practice:true", true);
		assert.equal(opening.cancelled, true);
		const replacement = f.animations.at(-1)!;
		f.natural = 400;
		f.morph.retarget("question:true");
		assert.equal(replacement.retargets, 0);
		f.morph.retarget("practice:true");
		assert.equal(replacement.retargets, 1);
	});
	it("disposes on Activity cleanup/unmount and reconnects without replaying a transition", () => {
		const f = fixture(); const animation = f.start();
		f.morph.dispose();
		assert.equal(animation.cancelled, true);
		f.natural = 358;
		f.morph.retarget("question:true");
		assert.equal(animation.retargets, 0);
		f.layout("question:true", true);
		assert.equal(f.animations.length, 1);
		f.morph.dispose();
	});
});

describe("native question reveal", () => {
	it("keeps the first frame still when the preparation row disappears before the question spacer grows", () => {
		const target = 112302;
		const previous = 111970;
		for (const top of [previous, previous - 31]) {
			assert.equal(target - questionScrollOrigin(top, target, previous), 332);
		}
		assert.equal(questionScrollOrigin(510, 820), 510);
		assert.equal(questionScrollOrigin(510, 820, 498), 510);
		assert.equal(questionScrollOrigin(510, 820, 821), 510);
		assert.equal(questionScrollOrigin(510, 820, 820), 820);
	});
	it("reserves final geometry before animating one compositor layer, with no height retargets", () => {
		const f = fixture(), layer = fixture();
		f.layout("composer", false);
		f.natural = 440;
		let calls = 0;
		f.morph.layout(f.shell, "question:true", true, () => {
			assert.equal(layer.animations.length, 0);
			assert.equal(f.shell.getBoundingClientRect().height, 440);
			calls++;
		}, layer.shell);
		assert.equal(calls, 1);
		assert.equal(f.animations.length, 0);
		assert.equal(layer.animations.length, 1);
		const animation = layer.animations[0]!;
		assert.deepEqual(animation.frames, [{ opacity: 0, transform: "translateY(180px)" }, { opacity: 1, transform: "translateY(0)" }]);
		f.natural = 510;
		f.morph.retarget("question:true");
		f.morph.layout(f.shell, "question:true", true, () => {}, layer.shell);
		assert.equal(layer.animations.length, 1);
		assert.equal(animation.retargets, 0);
		f.natural = 112;
		f.morph.layout(f.shell, "chat:-", false, () => {}, layer.shell);
		assert.equal(animation.cancelled, true);
		assert.equal(f.animations.length, 0, "the composer never animates its layout height on submit");
		assert.equal(layer.animations[1]?.frames[0]?.transform, "translateY(-24px)");
		f.morph.dispose();
		assert.equal(layer.animations[1]?.cancelled, true);
	});
	it("moves the transcript in both directions and releases it on reader input", () => {
		const f = fixture();
		const scroll = new EventTarget() as HTMLElement;
		for (const delta of [322, -142]) {
			const dispose = moveTranscript(f.shell, scroll, delta);
			const active = f.animations.at(-1)!;
			assert.equal(active.frames[0]?.transform, `translateY(${delta}px)`);
			assert.equal(active.frames[1]?.transform, "translateY(0)");
			scroll.dispatchEvent(new Event("wheel"));
			assert.equal(active.cancelled, true);
			dispose?.();
		}
	});
	it("honors reduced motion for both layout and reveal", () => {
		const restore = Object.getOwnPropertyDescriptor(globalThis, "window");
		Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => ({ matches: true }) } });
		try {
			const f = fixture(), layer = fixture();
			f.layout("composer", false);
			f.natural = 440;
			f.morph.layout(f.shell, "question:true", true, () => {}, layer.shell);
			moveTranscript(f.shell, layer.shell, 300);
			f.natural = 112;
			f.morph.layout(f.shell, "chat:-", false, () => {}, layer.shell);
			assert.equal(f.animations.length + layer.animations.length, 0);
		} finally {
			if (restore) Object.defineProperty(globalThis, "window", restore);
			else Reflect.deleteProperty(globalThis, "window");
		}
	});
});

describe("adaptive width FLIP", () => {
	it("uses the actual constrained width and resumes an interrupted scale without changing layout", async () => {
		const frameDescriptor = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
		let paint = () => {};
		Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (fn: () => void) => {
			paint = fn;
			return 1;
		} });
		let width = 600;
		let scale = 1;
		let finishes = 0;
		const animations: Keyframe[][] = [];
		const el = {
			getBoundingClientRect: () => ({ width: width * scale }),
			animate(frames: Keyframe[]) {
				animations.push(frames);
				return { finished: Promise.resolve(), playState: "running", cancel() { scale = 1; } };
			},
		} as unknown as HTMLElement;
		const morph = createDockWidthMorph();
		const finish = () => { finishes++; };
		try {
			morph.layout(el, 736, finish);
			paint();
			assert.equal(animations.length, 0);
			width = 500;
			morph.layout(el, 500, finish);
			assert.deepEqual(animations[0], [{ transform: "scaleX(1.2)" }, { transform: "scaleX(1)" }]);
			paint();
			scale = 1.125;
			width = 400;
			morph.layout(el, 400, finish);
			paint();
			assert.deepEqual(animations[1], [{ transform: "scaleX(1.40625)" }, { transform: "scaleX(1)" }]);
			await Promise.resolve();
			assert.equal(finishes, 1);
			assert.equal(morph.animating(), false);
		} finally {
			morph.dispose();
			if (frameDescriptor) Object.defineProperty(globalThis, "requestAnimationFrame", frameDescriptor);
			else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
		}
	});
});

describe("natural shell measurement", () => {
	for (const original of [null, { value: "scaleY(.8)", priority: "" }, { value: "none", priority: "important" }]) {
		it(`restores the exact inline transform and priority: ${JSON.stringify(original)}`, () => {
			const f = fixture(); f.start(); f.natural = 358; f.visible = 80;
			if (original) f.style.setProperty("transform", original.value, original.priority);
			assert.equal(naturalDockHeight(f.shell), 358);
			assert.equal(f.style.getPropertyValue("transform"), original?.value ?? "");
			assert.equal(f.style.getPropertyPriority("transform"), original?.priority ?? "");
		});
	}
	it("restores measurement styles in finally when layout fails", () => {
		const f = fixture(); f.style.setProperty("transform", "scaleY(.8)", "important"); f.failMeasurement = true;
		assert.throws(() => naturalDockHeight(f.shell), /layout failed/);
		assert.equal(f.style.getPropertyValue("transform"), "scaleY(.8)");
		assert.equal(f.style.getPropertyPriority("transform"), "important");
	});
	it("targets the CSS-clamped shell instead of manually adding content, borders or status heights", () => {
		const f = fixture(); const animation = f.start();
		f.advance(10); f.visible = 90; f.natural = 600; f.cap = 300;
		f.morph.retarget("question:true");
		assertFold(animation.frames, 90, 300);
	});
});
