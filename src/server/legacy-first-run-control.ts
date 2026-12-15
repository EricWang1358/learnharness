/** Private bootstrap adapter; only a trusted native owner supplies its IO.
 * Not an executable, a server route, or a command on the main bridge. */
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { addAbortSignal, type Readable } from "node:stream";
import {
	completeLegacyFirstRunChoice, inspectLegacyFirstRunChoice,
} from "./legacy-first-run-flow.ts";
import { LegacyFirstRunImportError } from "./legacy-first-run-import.ts";

const PRODUCT_ID = "io.github.ericwang1358.learnharness.dsh";
const PROFILE_NAME = "learning-profile";
const LIMIT = 64; // Raw bytes, including the final LF.
const ROUND_MS = 8_000;
const inspectFrame = Buffer.from('{"version":1,"op":"inspect"}\n');
const skipFrame = Buffer.from('{"version":1,"op":"skip"}\n');
const used = new WeakSet<Readable>();

interface HeldLease {
	readonly profile: string;
	/** Stable child-local witness of this exact native lease, not a wire ID. */
	readonly epoch: symbol;
}

export interface PrivateFirstRunOwner {
	/** Revocation or loss on the separate owner channel, not request EOF. */
	readonly closed: AbortSignal;
	/** Confirm the OS lease and its fixed canonical directory are still bound.
	 * Hold that same lease until the worker, including cleanup, has settled. */
	readonly confirmProfile: () => HeldLease | undefined | Promise<HeldLease | undefined>;
}

type Operation = "inspect" | "skip";
type Failure = "invalid-request" | "lease-unavailable" | "choice-conflict" | "state-unavailable";
type Reply =
	| { op: "state"; state: ReturnType<typeof inspectLegacyFirstRunChoice>["state"] }
	| { op: "skipped"; changed: boolean }
	| { op: "error"; code: Failure };

function line(reply: Reply): string {
	return JSON.stringify({ version: 1, ...reply }) + "\n";
}

function failure(code: Failure): string {
	return line({ op: "error", code });
}

async function readOne(input: Readable, signal: AbortSignal): Promise<Operation | "invalid" | undefined> {
	const frame = Buffer.alloc(LIMIT);
	let size = 0;
	try {
		for await (const chunk of addAbortSignal(signal, input)) {
			if (!Buffer.isBuffer(chunk) || chunk.length > LIMIT - size) return "invalid";
			chunk.copy(frame, size);
			size += chunk.length;
		}
		// Seeing a valid prefix is not enough. Wait for clean EOF to reject
		// duplicate fields, noncanonical encodings and appended commands.
		if (!input.readableEnded || signal.aborted) return undefined;
		const actual = frame.subarray(0, size);
		if (actual.equals(inspectFrame)) return "inspect";
		if (actual.equals(skipFrame)) return "skip";
		return "invalid";
	} catch {
		return undefined;
	}
}

function isFixedProfile(path: unknown): path is string {
	// Shape only. Filesystem identity is checked separately by the native
	// lease and the canonical directory checks of the frozen transaction.
	return typeof path === "string" && isAbsolute(path) && normalize(path) === path
		&& !/^[\\/]{2}/u.test(path) && basename(path) === PROFILE_NAME
		&& basename(dirname(path)) === PRODUCT_ID && path === join(dirname(path), PROFILE_NAME);
}

function confirmBeforeDeadline(
	confirm: PrivateFirstRunOwner["confirmProfile"],
	signal: AbortSignal,
	active: () => boolean,
): Promise<HeldLease | undefined> {
	if (!active()) return Promise.resolve(undefined);
	return new Promise(resolve => {
		const abort = () => resolve(undefined);
		signal.addEventListener("abort", abort, { once: true });
		const finish = (value?: HeldLease) => {
			signal.removeEventListener("abort", abort);
			resolve(active() ? value : undefined);
		};
		// Do not keep the transaction waiting for a broken owner or accept
		// a late receipt after cancellation. The raw exception never travels.
		void Promise.resolve().then(() => active() ? confirm() : undefined)
			.then(value => finish(value), () => finish());
	});
}

async function runRound(
	input: Readable,
	confirm: PrivateFirstRunOwner["confirmProfile"],
	signal: AbortSignal,
	active: () => boolean,
): Promise<string | undefined> {
	if (!active()) return undefined;
	const op = await readOne(input, signal);
	if (!active() || op === undefined) return undefined;
	if (op === "invalid") return failure("invalid-request");

	const first = await confirmBeforeDeadline(confirm, signal, active);
	if (!active()) return undefined;
	const { profile, epoch } = first ?? {};
	if (!isFixedProfile(profile) || typeof epoch !== "symbol") return failure("lease-unavailable");
	const verifyFirstRun = async () => {
		const next = await confirmBeforeDeadline(confirm, signal, active);
		return next?.profile === profile && next.epoch === epoch;
	};

	let reply: Reply;
	try {
		if (op === "inspect") {
			reply = { op: "state", state: inspectLegacyFirstRunChoice(profile).state };
		} else {
			// The frozen transaction revalidates the same lease before
			// staging and again immediately before its create-only commit.
			const result = await completeLegacyFirstRunChoice({ forkProfileDir: profile, verifyFirstRun }, { kind: "skip" });
			reply = { op: "skipped", changed: result.changed };
		}
	} catch (error) {
		if (!active()) return undefined;
		if (error instanceof LegacyFirstRunImportError && error.code === "first-run-not-owned") {
			return failure("lease-unavailable");
		}
		reply = {
			op: "error",
			code: error instanceof LegacyFirstRunImportError && error.code === "choice-conflict"
				? "choice-conflict" : "state-unavailable",
		};
	}
	// No state reply for a revoked owner, even if a commit already occurred.
	// A fresh authorized inspect, not an automatic skip, resolves ambiguity.
	const live = await verifyFirstRun();
	if (!active()) return undefined;
	return live ? line(reply) : failure("lease-unavailable");
}

/** Returns at most one fixed reply line for the owner's private pipe.
 * Undefined denotes cancellation, premature loss or expiry; no logging. */
export async function servePrivateFirstRunControl(input: Readable, owner: PrivateFirstRunOwner): Promise<string | undefined> {
	if (used.has(input)) return undefined;
	used.add(input);
	if (owner.closed.aborted) return undefined;
	const limit = new AbortController();
	const expires = performance.now() + ROUND_MS;
	const timer = setTimeout(() => limit.abort(), ROUND_MS);
	const signal = AbortSignal.any([owner.closed, limit.signal]);
	try {
		return await runRound(input, owner.confirmProfile, signal, () => !signal.aborted && performance.now() < expires);
	} finally {
		clearTimeout(timer);
	}
}
