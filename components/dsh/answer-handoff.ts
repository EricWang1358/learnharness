"use client";

import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { useAnswerExchange, type DraftRpc, type SharedValue } from "@/dsh-plugin/src/answer-exchange.jsx";
import { toolQuestionKind, type PendingQuestion, type QuestionFormDraft } from "@/src/core";
import type { DepartingAnswers } from "./departing-answers";
import type { BuiltinSubmissionCapture, PrepareBuiltinSubmission } from "../plugin-submission-adapters";
import type { NativeQuestionViewState, ViewReaderRef } from "../session-view-readers";
import { workspaceRequest } from "./workspace";
import { draftCard, type ClassroomDraft } from "./drafts";
import { answerForm, nativeAnswerKey, queuedAnswer, sameAnswer, shareAnswer } from "./answer-fields";

export interface AnswerGate {
	claim?(): Promise<boolean>;
	release(): void;
}
export type SkipGate = (send: (refused: () => void) => void) => Promise<void>;

export interface AnswerHandoff {
	space: string;
	owner: boolean;
	departures?: DepartingAnswers;
	read(): ClassroomDraft | undefined;
	hasPrivateInput?(): boolean;
	skip?: { current: SkipGate | null };
	clear(previous: ClassroomDraft): void;
	prepare(input: BuiltinSubmissionCapture, gate: AnswerGate): Promise<boolean>;
}

// Never close over the session or the dock while waiting for a detached save.
function scopedRequest(course: string, space?: string, native?: string): DraftRpc {
	return command => workspaceRequest({ action: "answer-drafts", course, space, native, command });
}

function visibleCard(pending: PendingQuestion) {
	const card = draftCard(pending);
	if (!card) return;
	const quiz = toolQuestionKind(pending.tool) === "quiz";
	return JSON.stringify({
		stem: card.question, options: card.options.map(o => o.label), context: card.context,
		multi: card.multi, confidence: quiz, canSkip: quiz,
	});
}

/** The native form is intentionally uncontrolled. Reread it only inside the
 * dock, keeping transcript rendering independent from typing and polling.
 * An accepted remote edit remounts this form only, never the session. */
export function useAnswerHandoff(course: string, host: AnswerHandoff | undefined,
	pending: PendingQuestion | null, reviewing: boolean, paused: boolean, preference: number | null | undefined,
	reader: ViewReaderRef<NativeQuestionViewState>, save: (form: QuestionFormDraft | undefined) => void,
	prepare: PrepareBuiltinSubmission) {
	const native = host?.owner ? nativeAnswerKey(pending, reviewing) : undefined;
	const space = host?.space, departures = host?.departures;
	const draft = native && pending && host ? host.read() : undefined;
	const local = native && pending ? shareAnswer(pending, draft) : undefined;
	const protectedDraft = !!(draft?.review || draft?.submittedAt || (draft?.form && !local));
	const scope = JSON.stringify([course, space]);
	const rpc = useMemo(() => scopedRequest(course, space, native), [course, space, native]);
	const card = useMemo(() => native && pending && departures ? visibleCard(pending) : undefined, [native, pending, departures]);
	const lifetime = useMemo(() => !protectedDraft && departures && native && card && space
		? departures.bind(course, space, native, JSON.parse(card), rpc) : undefined, [course, space, native, card, rpc, departures, protectedDraft]);
	const [, edited] = useReducer((n: number) => n + 1, 0);
	const [epoch, replaceForm] = useReducer((n: number) => n + 1, 0);
	const touched = useRef<string | undefined>(undefined);
	const current = () => native && pending && host ? shareAnswer(pending, host.read()) : undefined;
	const held = lifetime?.edit;
	// A full session store can retain a valid, earlier version. Only a
	// matching in-window writer knows the last edit for this exact card.
	const restore = lifetime && held && pending && !sameAnswer(held, local)
		? answerForm(held, pending, lifetime.card.options.length, lifetime.card.multi) : undefined;
	useLayoutEffect(() => {
		if (restore && host?.read() === draft && sameAnswer(current(), local)) save(restore);
	});
	const raw = restore ? held : local;
	// The native dock snapshots the initial preference once it loads. It
	// isn't an edit, and must not conflict with a draft on another client.
	const value = raw && (raw.text || raw.thinking || raw.picks.length || raw.dontKnow ||
		held || touched.current === native || (pending && (pending.tool === "probe" || pending.tool === "quiz") &&
			raw.confidence !== (preference ?? 50))) ? raw : undefined;
	const privateInput = () => !!host?.hasPrivateInput?.() || !!host?.read()?.readingThinking;
	const exchange: ReturnType<typeof useAnswerExchange> = useAnswerExchange({
		scope, enabled: !!host, native, value, paused, lifetime, rpc, onSynced: lifetime?.synced,
		get privateInput() { return !!native && privateInput(); },
		replace(incoming) {
			if (!host || !native || !pending || !sameAnswer(current(), raw)) return false;
			if (incoming) {
				const card = draftCard(pending);
				const form = card && answerForm(incoming, pending, card.options.length, card.multi);
				if (!form) return false;
				touched.current = native;
				save(form);
			} else if (draft) {
				touched.current = undefined;
				host.clear(draft);
			} else return false;
			lifetime?.changed(undefined);
			replaceForm();
		},
		submit(queued) {
			if (!host || !native || !pending || paused || privateInput() || !sameAnswer(current(), queued)) return false;
			const read = reader.current;
			const question = read?.().question;
			if (!question || question.id !== pending.toolCallId ||
				!answerForm(queued, pending, question.options.length, question.mode === "multi-select")) return false;
			const request = queuedAnswer(question, queued);
			if (!request) return false;
			return host.prepare({
				question, capture: () => request,
				isCurrent: () => reader.current === read && !privateInput() && sameAnswer(current(), queued),
			}, { release: exchange.release });
		},
	});
	// Keep one revocable registration per original question. The Electron
	// host keeps the local server running while this receipt is outstanding.
	const revokeClose = useRef<(() => void) | undefined>(undefined);
	const prepareClose = exchange.prepareClose;
	useLayoutEffect(() => {
		if (!native || !window.lh?.onPrepareClose) return;
		const off = window.lh.onPrepareClose(async invalidate => {
			revokeClose.current = invalidate;
			return prepareClose();
		}, true);
		return () => {
			revokeClose.current = undefined;
			off();
		};
	}, [native, prepareClose]);
	// A skip confirmation may have been opened before a peer queued an
	// answer. Compete for the same revision as a local or remote submit.
	const skip = host?.skip;
	useLayoutEffect(() => {
		if (!native || !skip) return;
		skip.current = async send => {
			if (exchange.blocked || !sameAnswer(raw, current()) || !await exchange.claim(value)) return;
			if (!skip.current || !sameAnswer(raw, current())) { exchange.release(); return; }
			send(exchange.release);
		};
		return () => { skip.current = null; };
	});
	function changed(form: QuestionFormDraft | undefined) {
		const before = current();
		save(form);
		if (!native) return;
		const after = current();
		if (sameAnswer(before, after)) return;
		revokeClose.current?.();
		revokeClose.current = undefined;
		if (before || after?.text || after?.thinking || after?.picks.length || after?.dontKnow ||
			(after && pending && toolQuestionKind(pending.tool) === "quiz" && after.confidence !== (preference ?? 50))) {
			touched.current = native;
			lifetime?.changed(after);
		}
		edited();
	}
	function submit(input: BuiltinSubmissionCapture) {
		if (!native || !host) return prepare(input);
		if (exchange.blocked) return;
		let captured: SharedValue | undefined;
		void host.prepare({
			...input,
			capture: () => {
				const request = input.capture();
				captured ??= current();
				return request;
			},
		}, {
			async claim() {
				if (!sameAnswer(captured, current()) || !await exchange.claim(captured)) return false;
				if (sameAnswer(captured, current())) return true;
				exchange.release();
				return false;
			},
			release: exchange.release,
		});
	}
	return { panel: exchange.panel, blocked: !!native && exchange.blocked, receipt: !!native && exchange.receipt, epoch, changed, submit,
		form: native ? restore ?? draft?.form : undefined, native };
}
