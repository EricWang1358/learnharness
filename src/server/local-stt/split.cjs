"use strict";

/** Adapted from #905. Parakeet attends over the whole input, so limit each
 * decode to 30 seconds, splitting near a quiet frame to reduce word cuts.
 * Returns [start, end) sample ranges with no gaps or overlap. */
function splitAtQuietPoints(samples, sampleRate, maxSeconds = 30, minTailSeconds = 0) {
	const total = samples.length;
	const maxLen = Math.floor(maxSeconds * sampleRate);
	if (total <= maxLen) return total === 0 ? [] : [[0, total]];
	const frame = Math.max(1, Math.floor(0.02 * sampleRate));
	const ranges = [];
	let start = 0;
	while (total - start > maxLen) {
		const searchFrom = start + Math.floor((maxLen * 2) / 3);
		const searchTo = Math.min(start + maxLen, total - Math.floor(minTailSeconds * sampleRate)) - frame;
		let best = start + maxLen;
		let bestEnergy = Infinity;
		for (let at = searchFrom; at <= searchTo; at += frame) {
			let energy = 0;
			for (let i = at; i < at + frame; i++) energy += samples[i] * samples[i];
			if (energy < bestEnergy) {
				bestEnergy = energy;
				best = at + Math.floor(frame / 2);
			}
		}
		ranges.push([start, best]);
		start = best;
	}
	ranges.push([start, total]);
	return ranges;
}

/** Qwen can translate or omit a complete utterance when the next one is
 * in a different language. Give it separate clips at sustained, low-energy
 * pauses. Keep short hesitations and isolated words with their context.
 * Every sample belongs to exactly one window, even at the 30s limit. */
function qwenWindows(samples, sampleRate) {
	const frame = Math.max(1, Math.round(sampleRate / 50));
	const gaps = [];
	let first = -1;
	let last = 0;
	for (let at = 0; at < samples.length; at += frame) {
		let energy = 0;
		const next = Math.min(samples.length, at + frame);
		for (let i = at; i < next; i++) energy += samples[i] * samples[i];
		// Quiet room noise below about -49 dBFS should still count as a pause.
		if (energy < 0.0035 ** 2 * (next - at)) continue;
		if (first < 0) first = at;
		else if (at - last >= sampleRate * 0.54) gaps.push([last, at]);
		last = next;
	}
	const windows = [];
	let start = 0;
	const add = end => {
		// Don't leave a fraction of a word in a final sub-300ms window.
		for (const [a, b] of splitAtQuietPoints(samples.subarray(start, end), sampleRate, 30, 1.5)) {
			windows.push([a + start, b + start]);
		}
		start = end;
	};
	for (const [a, b] of gaps) {
		// Very short mixed phrases can lose their source language when
		// decoded alone. Keep four seconds of context on both sides.
		if (a - first < sampleRate * 4 || last - b < sampleRate * 4) continue;
		add(Math.floor((a + b) / 2));
		first = b;
	}
	add(samples.length);
	return windows;
}

function pcm16ToFloat32(pcm) {
	const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	const out = new Float32Array(view.byteLength / 2);
	for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
	return out;
}

module.exports = { splitAtQuietPoints, qwenWindows, pcm16ToFloat32 };
