import assert from "node:assert/strict";
import test from "node:test";

const writer = Object.freeze({
	sha256: "9e885f7b8d1f018ed1df93c137d517ab212a358291a04ae3bf5b75348047287f",
	sourceSha256: "8ed946abaa2484648c6a250b760abcad7c2aead2f384df591d10adeb6fef1927",
	distributionSha256: "062bedf05da1c2963f1549e2dcdff875cee774e92aeef1493078df1309a3ff05",
});
const runtimeLock = "3e3cce9806084eefc9659e9c6dbb5d22500894bab4dfe2bf42d97edbe562f00c";

// A complete first lesson; not the separate arithmetic/transport smoke.
export const privateBetaAcceptanceFixture = Object.freeze({
	provider: "classroom",
	model: "tutor",
	topic: "二叉树",
	diagnosticFeedback: "你把 D 也算进了直接孩子。A 直接连 B、C；D 直接连的是 B。",
	continuedFeedback: "正确。A→B→D 有三个节点，但树高按两条边算。",
	name: "binary-tree-course.md",
	markdown: "# 二叉树课笔记\n\n- A 的直接孩子是 B、C；D 是 A 的孙节点。\n- A→B→D 有三个节点、两条边；树高是 2。\n",
});

type ArtifactCore = {
	sourceCommit: string;
	sourceTree: string;
	exeSha256: string;
	asarSha256: string;
	nonDshResourcesSha256: string;
};
type Portable = { version: number; sha256: string; bytes: number; files: number; directories: number };
type Writer = { sha256: string; sourceSha256: string; distributionSha256: string };
export type PrivateBetaProductArtifact = ArtifactCore & {
	portableContents: Portable;
	verifiedDshWriter: Writer;
	dshNodeSha256: string;
	dshLockSha256: string;
	electronVersion: string;
	dshNodeVersion: string;
};

type Ownership = { app: object; child: object; dshPeer: object };
type Selection = { provider: string; model: string };
type Retry = { event: string; seq: number; turn: number; step: number; id: string; attempt: number };
type Attempt = { phase: string; status: number; model: string; messagesDigest: string };
type Question = {
	kind: string; questionId: string; answerId: string; questionSeq: number; answerSeq: number;
	visibleActualCard: boolean; realSubmittedChoice: boolean; correct: boolean; durableGrades: number;
	visibleFeedback: string; feedbackSeq: number;
};
type NoteWrite = {
	inputId: string; turn: number; sourceFile: object; operation: string; publishes: number; writeSeq: number;
	presentSeq: number; endSeq: number; bytes: Uint8Array; exclusiveCreate: boolean;
	presentName: string; writerFlushObserved: boolean;
};

/** Only the trusted native supervisor can supply these observations. Full
 * portable receipts are independently captured on the stopped product tree,
 * not copied out of its build receipt. The native disk/ADS/ancestor checks
 * are independent of the Node manifest. Local references (app, owned frame,
 * peer and original FileID lease) never become JSON or product inputs.
 */
export type PrivateBetaProductObservations = {
	artifact: PrivateBetaProductArtifact;
	artifactRuntime: { beforeLaunch: Portable; afterShutdown: Portable; nativeTreeBefore: boolean; nativeTreeAfter: boolean };
	admission: Pick<Ownership, "app" | "child"> & { window: object; mainFrame: object; route: string; verifiedNativeTopDocument: boolean };
	selection: Ownership & { savedOfficialDefault: Selection; pinnedOnNewCourse: Selection; appStrong: Selection | null };
	course: Ownership & {
		window: object; mainFrame: object; verifiedOwnedCurrentFrame: boolean; id: string; nativeSessionId: string; topic: string;
		streamFinished: boolean; submittedInputs: string[]; diagnosticHandoff: boolean; questions: Question[];
		staleAnswerStatus: number; staleAnswerModelAttempts: number;
		providerAttempts: Attempt[]; retries: Retry[]; manualRetries: number;
		save: {
			inputId: string; replyId: string; explicitUserSave: boolean; inputSeq: number;
			visibleReplies: number; durableReplies: number; completedTurns: number;
		};
		write: NoteWrite;
	};
	preview: Ownership & {
		window: object; courseId: string; name: string; replyId: string; sourceFile: object;
		view: string; actuallyOpened: boolean; attestedOriginalRead: boolean; bytes: Uint8Array;
	};
	denial: {
		noCapabilityStatus: number; foreignCourseReadStatus: number; foreignCourseWriteStatus: number; foreignStateUnchanged: boolean;
		missingOfficialDefault: { status: number; code: string; coursesWritten: number; providerAttempts: number };
	};
	missingDsh: {
		artifact: ArtifactCore; onlyMissingRuntimeResource: boolean; startedClassroom: boolean;
		closedWithRefusal: boolean; providerAttempts: number; legacyDispatches: number;
	};
	cleanup: { ownedWindowClosed: boolean; ownedProcessTreeEmpty: boolean };
};

function requireEvidence(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error("Windows private Beta product acceptance: " + reason);
}

const sha256 = /^[a-f0-9]{64}$/u;
const git = /^[a-f0-9]{40}$/u;
const courseId = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const offset = (n: number) => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number) => offset(n) && n > 0;
const handle = (value: unknown): value is object => typeof value === "object" && value !== null;
const digestMatches = (expected: string, observed: string) => sha256.test(expected) && observed === expected;
const sameOwner = (one: Ownership, other: Ownership) =>
	one.app === other.app && one.child === other.child && one.dshPeer === other.dshPeer;
const sameCore = (one: ArtifactCore, other: ArtifactCore) =>
	git.test(one.sourceCommit) && git.test(one.sourceTree) && one.sourceCommit === other.sourceCommit && one.sourceTree === other.sourceTree &&
	digestMatches(one.exeSha256, other.exeSha256) && digestMatches(one.asarSha256, other.asarSha256) &&
	digestMatches(one.nonDshResourcesSha256, other.nonDshResourcesSha256);
const samePortable = (one: Portable, other: Portable) => one.version === 1 && other.version === 1 &&
	digestMatches(one.sha256, other.sha256) && [one.bytes, one.files, one.directories].every(positive) &&
	one.bytes === other.bytes && one.files === other.files && one.directories === other.directories;
const verifiedWriter = (value: Writer) => value.sha256 === writer.sha256 &&
	value.sourceSha256 === writer.sourceSha256 && value.distributionSha256 === writer.distributionSha256;
const fixtureSelection = ({ provider, model }: Selection) =>
	provider === privateBetaAcceptanceFixture.provider && model === privateBetaAcceptanceFixture.model;
const worksheet = Buffer.from(privateBetaAcceptanceFixture.markdown);
const fixtureBytes = (bytes: Uint8Array) => bytes instanceof Uint8Array &&
	bytes.byteLength === worksheet.byteLength && Buffer.from(bytes).equals(worksheet);

const expectedPhases = [
	["diagnostic", 200], ["diagnostic-feedback", 200], ["teaching", 200], ["teaching-feedback", 200],
	["save-write", 200], ["save-present", 429], ["save-present", 200], ["save-final", 200],
] as const;

function verifyContract(expected: PrivateBetaProductArtifact, observations: PrivateBetaProductObservations): void {
	const { artifact, artifactRuntime, admission, selection, course, preview, denial, missingDsh, cleanup } = observations;
	requireEvidence(sameCore(expected, artifact) && digestMatches(expected.dshNodeSha256, artifact.dshNodeSha256) &&
		artifact.dshLockSha256 === runtimeLock && expected.dshLockSha256 === runtimeLock &&
		verifiedWriter(expected.verifiedDshWriter) && verifiedWriter(artifact.verifiedDshWriter) &&
		expected.electronVersion === "44.9.3" && artifact.electronVersion === expected.electronVersion &&
		expected.dshNodeVersion === "26.15.0" && artifact.dshNodeVersion === expected.dshNodeVersion, "ARTIFACT_MISMATCH");
	requireEvidence(artifactRuntime.nativeTreeBefore === true && artifactRuntime.nativeTreeAfter === true &&
		samePortable(expected.portableContents, artifact.portableContents) &&
		samePortable(expected.portableContents, artifactRuntime.beforeLaunch) &&
		samePortable(expected.portableContents, artifactRuntime.afterShutdown), "SAME_PORTABLE_BYTES_UNPROVED");
	requireEvidence(admission.verifiedNativeTopDocument === true && admission.route === "/chat/new" &&
		[admission.app, admission.child, admission.window, admission.mainFrame].every(handle) &&
		new Set([admission.app, admission.child, admission.window, admission.mainFrame]).size === 4 &&
		course.app === admission.app && course.child === admission.child && course.window === admission.window &&
		course.verifiedOwnedCurrentFrame === true && handle(course.mainFrame), "NATIVE_COURSE_ADMISSION_UNPROVED");
	requireEvidence(handle(selection.dshPeer) && selection.app === admission.app && selection.child === admission.child &&
		selection.appStrong === null && fixtureSelection(selection.savedOfficialDefault) &&
		fixtureSelection(selection.pinnedOnNewCourse), "OFFICIAL_DEFAULT_UNPROVED");
	requireEvidence(sameOwner(selection, course) && courseId.test(course.id) && course.nativeSessionId === course.id &&
		course.topic === privateBetaAcceptanceFixture.topic && course.streamFinished === true &&
		course.submittedInputs.length === 4 && Array.from(course.submittedInputs).every(value => typeof value === "string" && value.length > 0) &&
		new Set(course.submittedInputs).size === 4, "OWNED_LESSON_UNPROVED");
	const [diagnostic, continued] = course.questions;
	requireEvidence(course.diagnosticHandoff === true && course.questions.length === 2 &&
		diagnostic && continued && diagnostic.kind === "probe" && continued.kind === "quiz" &&
		[diagnostic, continued].every(question =>
			question.visibleActualCard === true && question.realSubmittedChoice === true && question.durableGrades === 1 &&
			question.questionId.length > 0 && question.answerId.length > 0 &&
			[question.questionSeq, question.answerSeq, question.feedbackSeq].every(offset) &&
			question.questionSeq < question.answerSeq && question.answerSeq < question.feedbackSeq) &&
		diagnostic.questionId !== continued.questionId && diagnostic.answerId !== continued.answerId &&
		course.submittedInputs[1] === diagnostic.answerId && course.submittedInputs[2] === continued.answerId &&
		diagnostic.correct === false && diagnostic.visibleFeedback === privateBetaAcceptanceFixture.diagnosticFeedback &&
		diagnostic.feedbackSeq < continued.questionSeq &&
		continued.correct === true && continued.visibleFeedback === privateBetaAcceptanceFixture.continuedFeedback,
	"DIAGNOSIS_FEEDBACK_CONTINUATION_UNPROVED");
	// The private owner checks the actual question before it opens the
	// host and returns 409. The separate non-packaged Linux route's 400
	// for this fixture is not witness of the packaged front door.
	requireEvidence(course.staleAnswerStatus === 409 && course.staleAnswerModelAttempts === 0,
		"ANSWER_REPLAY_NOT_CLOSED");

	const attempts = course.providerAttempts;
	const failed = attempts[5], retried = attempts[6];
	requireEvidence(attempts.length === expectedPhases.length && expectedPhases.every(([phase, status], index) => {
		const attempt = attempts[index];
		return attempt?.phase === phase && attempt.status === status && attempt.model === privateBetaAcceptanceFixture.model &&
			sha256.test(attempt.messagesDigest);
	}) && failed && retried && failed.messagesDigest === retried.messagesDigest, "PROVIDER_SEQUENCE_NOT_ONE_RETRY");
	const [scheduled, picked] = course.retries;
	requireEvidence(course.manualRetries === 0 && course.retries.length === 2 && scheduled && picked &&
		scheduled.event === "llm/retry:RATE_LIMIT" && picked.event === "llm/retry-started" &&
		scheduled.id.length > 0 && scheduled.id === picked.id && positive(course.write.turn) && scheduled.turn === course.write.turn &&
		picked.turn === course.write.turn && offset(scheduled.step) && scheduled.step === picked.step &&
		scheduled.attempt === 1 && picked.attempt === 1 && offset(scheduled.seq) && offset(picked.seq) &&
		scheduled.seq < picked.seq, "NATIVE_AUTOMATIC_RETRY_UNPROVED");
	const { save, write } = course;
	requireEvidence(save.explicitUserSave === true && course.submittedInputs[3] === save.inputId &&
		save.inputId === write.inputId && save.replyId.length > 0 &&
		save.visibleReplies === 1 && save.durableReplies === 1 && save.completedTurns === 1 &&
		[save.inputSeq, write.writeSeq, write.presentSeq, write.endSeq].every(offset) &&
		continued.feedbackSeq < save.inputSeq && save.inputSeq < write.writeSeq && write.writeSeq < scheduled.seq &&
		picked.seq < write.presentSeq && write.presentSeq < write.endSeq &&
		write.operation === "create" && write.exclusiveCreate === true && handle(write.sourceFile) &&
		write.writerFlushObserved === true && write.publishes === 1 && write.presentName === privateBetaAcceptanceFixture.name &&
		fixtureBytes(write.bytes), "DURABLE_MARKDOWN_UNPROVED");
	// The existing classroom can use a plain read-only note or the adapted
	// official view. A real read of the original file and a user's open in
	// this same owned classroom are required either way; no journal fallback.
	requireEvidence(sameOwner(selection, preview) && preview.window === course.window &&
		preview.courseId === course.id && preview.replyId === save.replyId && preview.name === write.presentName &&
		preview.sourceFile === write.sourceFile && preview.actuallyOpened === true && preview.attestedOriginalRead === true &&
		(preview.view === "classroom-native-file" || preview.view === "classroom-official-markdown") &&
		fixtureBytes(preview.bytes), "SAME_COURSE_FILE_OPEN_UNPROVED");
	requireEvidence(denial.missingOfficialDefault.status === 503 && denial.missingOfficialDefault.code === "dsh_native_settings_required" &&
		denial.missingOfficialDefault.coursesWritten === 0 && denial.missingOfficialDefault.providerAttempts === 0,
	"UNCONFIGURED_NATIVE_DEFAULT_NOT_CLOSED");
	requireEvidence(denial.noCapabilityStatus === 403 && denial.foreignCourseReadStatus === 404 &&
		denial.foreignCourseWriteStatus === 404 && denial.foreignStateUnchanged === true, "FOREIGN_SCOPE_NOT_CLOSED");
	requireEvidence(sameCore(expected, missingDsh.artifact) && missingDsh.onlyMissingRuntimeResource === true &&
		missingDsh.startedClassroom === false && missingDsh.closedWithRefusal === true && missingDsh.providerAttempts === 0 &&
		missingDsh.legacyDispatches === 0, "MISSING_DSH_NOT_FAIL_CLOSED");
	requireEvidence(cleanup.ownedWindowClosed === true && cleanup.ownedProcessTreeEmpty === true, "OWNED_CLEANUP_UNPROVED");
}

/** Call from a separately authorized trusted Windows x64 runner only. The
 * positive fixture below is strictly a contract unit test, not a launch. */
export function verifyWindowsPrivateBetaProductAcceptance(expected: PrivateBetaProductArtifact,
	observations: PrivateBetaProductObservations): void {
	requireEvidence(process.platform === "win32" && process.arch === "x64", "NATIVE_WINDOWS_RUN_REQUIRED");
	verifyContract(expected, observations);
}

function contractFixture() {
	const artifact = {
		sourceCommit: "a".repeat(40), sourceTree: "b".repeat(40), exeSha256: "c".repeat(64), asarSha256: "d".repeat(64),
		nonDshResourcesSha256: "e".repeat(64), dshNodeSha256: "f".repeat(64), dshLockSha256: runtimeLock,
		electronVersion: "44.9.3", dshNodeVersion: "26.15.0",
		verifiedDshWriter: { ...writer },
		portableContents: { version: 1, sha256: "5".repeat(64), bytes: 400_000, files: 190, directories: 18 },
	};
	const { portableContents } = artifact;
	const owner = { app: {}, child: {}, dshPeer: {} };
	const window = {};
	const sourceFile = {};
	const bytes = Buffer.from(privateBetaAcceptanceFixture.markdown);
	const model = { provider: privateBetaAcceptanceFixture.provider, model: privateBetaAcceptanceFixture.model };
	const id = "chat_1_1234abcd";
	const modelDigests = ["1", "2", "3", "4", "5", "6", "6", "7"];
	const observations: PrivateBetaProductObservations = {
		artifact: { ...artifact, portableContents: { ...portableContents }, verifiedDshWriter: { ...writer } },
		artifactRuntime: { beforeLaunch: { ...portableContents }, afterShutdown: { ...portableContents }, nativeTreeBefore: true, nativeTreeAfter: true },
		admission: { app: owner.app, child: owner.child, window, mainFrame: {}, route: "/chat/new", verifiedNativeTopDocument: true },
		selection: { ...owner, appStrong: null, savedOfficialDefault: model, pinnedOnNewCourse: { ...model } },
		course: {
			...owner, window, mainFrame: {}, verifiedOwnedCurrentFrame: true, id, nativeSessionId: id,
			topic: privateBetaAcceptanceFixture.topic, streamFinished: true, diagnosticHandoff: true,
			submittedInputs: ["open", "first", "second", "save"], staleAnswerStatus: 409, staleAnswerModelAttempts: 0,
			questions: [
				{ kind: "probe", questionId: "q-diagnostic", answerId: "first", questionSeq: 6, answerSeq: 10,
					visibleActualCard: true, realSubmittedChoice: true, correct: false, durableGrades: 1,
					visibleFeedback: privateBetaAcceptanceFixture.diagnosticFeedback, feedbackSeq: 13 },
				{ kind: "quiz", questionId: "q-continued", answerId: "second", questionSeq: 20, answerSeq: 24,
					visibleActualCard: true, realSubmittedChoice: true, correct: true, durableGrades: 1,
					visibleFeedback: privateBetaAcceptanceFixture.continuedFeedback, feedbackSeq: 29 },
			],
			providerAttempts: expectedPhases.map(([phase, status], index) => ({ phase, status, model: model.model, messagesDigest: modelDigests[index]!.repeat(64) })),
			retries: [
				{ event: "llm/retry:RATE_LIMIT", seq: 37, turn: 4, step: 2, id: "synthetic-retry", attempt: 1 },
				{ event: "llm/retry-started", seq: 38, turn: 4, step: 2, id: "synthetic-retry", attempt: 1 },
			],
			manualRetries: 0,
			save: { inputId: "save", replyId: "saved-reply", explicitUserSave: true, inputSeq: 31, visibleReplies: 1, durableReplies: 1, completedTurns: 1 },
			write: { inputId: "save", turn: 4, sourceFile, operation: "create", publishes: 1, writeSeq: 35, presentSeq: 40, endSeq: 48,
				bytes, exclusiveCreate: true, presentName: privateBetaAcceptanceFixture.name, writerFlushObserved: true },
		},
		preview: { ...owner, window, courseId: id, name: privateBetaAcceptanceFixture.name, replyId: "saved-reply", sourceFile,
			view: "classroom-native-file", actuallyOpened: true, attestedOriginalRead: true, bytes: Buffer.from(bytes) },
		denial: {
			noCapabilityStatus: 403, foreignCourseReadStatus: 404, foreignCourseWriteStatus: 404, foreignStateUnchanged: true,
			missingOfficialDefault: { status: 503, code: "dsh_native_settings_required", coursesWritten: 0, providerAttempts: 0 },
		},
		missingDsh: { artifact: { ...artifact }, onlyMissingRuntimeResource: true, startedClassroom: false,
			closedWithRefusal: true, providerAttempts: 0, legacyDispatches: 0 },
		cleanup: { ownedWindowClosed: true, ownedProcessTreeEmpty: true },
	};
	return { artifact, observations };
}

test("private Windows acceptance follows one real lesson and exact portable bytes (contract-only)", async t => {
	const { artifact, observations } = contractFixture();
	assert.doesNotThrow(() => verifyContract(artifact, observations), "a real file does not require the vendor's exact sidebar");
	observations.preview.view = "classroom-official-markdown";
	assert.doesNotThrow(() => verifyContract(artifact, observations), "a verified same-file official renderer remains welcome");
	const contrasts: [string, string, (x: PrivateBetaProductObservations) => void][] = [
		["stale artifact", "ARTIFACT_MISMATCH", x => { x.artifact.asarSha256 = "0".repeat(64); }],
		["a different writer leaf", "ARTIFACT_MISMATCH", x => { x.artifact.verifiedDshWriter.sha256 = "0".repeat(64); }],
		["build receipt without the full launched tree", "SAME_PORTABLE_BYTES_UNPROVED", x => { x.artifactRuntime.beforeLaunch.sha256 = "0".repeat(64); }],
		["package changed during the lesson", "SAME_PORTABLE_BYTES_UNPROVED", x => { x.artifactRuntime.afterShutdown.files--; }],
		["Node manifest without native Windows tree boundaries", "SAME_PORTABLE_BYTES_UNPROVED", x => { x.artifactRuntime.nativeTreeAfter = false; }],
		["HTTP only without native admission", "NATIVE_COURSE_ADMISSION_UNPROVED", x => { x.admission.verifiedNativeTopDocument = false; }],
		["a frame without current ownership drove the course", "NATIVE_COURSE_ADMISSION_UNPROVED", x => { x.course.verifiedOwnedCurrentFrame = false; }],
		["a different classroom window drove the course", "NATIVE_COURSE_ADMISSION_UNPROVED", x => { x.course.window = {}; }],
		["fallback to old App Strong", "OFFICIAL_DEFAULT_UNPROVED", x => { x.selection.appStrong = x.selection.savedOfficialDefault; }],
		["a synthetic single-turn smoke stood in for the lesson", "OWNED_LESSON_UNPROVED", x => { x.course.submittedInputs = ["save"]; }],
		["no actual lesson opening input", "OWNED_LESSON_UNPROVED", x => { delete x.course.submittedInputs[0]; }],
		["native and classroom course identity differ", "OWNED_LESSON_UNPROVED", x => { x.course.nativeSessionId = "chat_2_1234abcd"; }],
		["duplicate answer", "DIAGNOSIS_FEEDBACK_CONTINUATION_UNPROVED", x => { x.course.questions[0]!.durableGrades = 2; }],
		["generic feedback rather than correction", "DIAGNOSIS_FEEDBACK_CONTINUATION_UNPROVED", x => { x.course.questions[0]!.visibleFeedback = "Wrong."; }],
		["the teacher continued before feedback", "DIAGNOSIS_FEEDBACK_CONTINUATION_UNPROVED", x => { x.course.questions[1]!.questionSeq = 12; }],
		["a submitted choice was inferred rather than observed", "DIAGNOSIS_FEEDBACK_CONTINUATION_UNPROVED", x => { x.course.questions[1]!.realSubmittedChoice = false; }],
		["the old answer replayed a provider call", "ANSWER_REPLAY_NOT_CLOSED", x => { x.course.staleAnswerModelAttempts = 1; }],
		["the non-packaged route response substituted for private admission", "ANSWER_REPLAY_NOT_CLOSED", x => { x.course.staleAnswerStatus = 400; }],
		["omitted native request", "PROVIDER_SEQUENCE_NOT_ONE_RETRY", x => { delete x.course.providerAttempts[0]; }],
		["provider retry replays a different step", "PROVIDER_SEQUENCE_NOT_ONE_RETRY", x => { x.course.providerAttempts[6]!.messagesDigest = "9".repeat(64); }],
		["provider retry without matching DSH retry", "NATIVE_AUTOMATIC_RETRY_UNPROVED", x => { x.course.retries[1]!.id = "another"; }],
		["manual retry substituted for automatic retry", "NATIVE_AUTOMATIC_RETRY_UNPROVED", x => { x.course.manualRetries = 1; }],
		["retry witnesses have no actual turn number", "NATIVE_AUTOMATIC_RETRY_UNPROVED", x => {
			x.course.write.turn = -1;
			x.course.retries[0]!.turn = x.course.retries[1]!.turn = -1;
		}],
		["note was written before the user asked to save", "DURABLE_MARKDOWN_UNPROVED", x => { x.course.write.writeSeq = 30; }],
		["same-writer durability not observed", "DURABLE_MARKDOWN_UNPROVED", x => { x.course.write.writerFlushObserved = false; }],
		["duplicated durable save reply", "DURABLE_MARKDOWN_UNPROVED", x => { x.course.save.durableReplies = 2; }],
		["native write bytes differ", "DURABLE_MARKDOWN_UNPROVED", x => { x.course.write.bytes = Buffer.from("wrong note"); }],
		["saved snapshot stood in for the file", "SAME_COURSE_FILE_OPEN_UNPROVED", x => { x.preview.view = "managed-dsh-snapshot"; }],
		["same-name, same-bytes file replaced the original", "SAME_COURSE_FILE_OPEN_UNPROVED", x => { x.preview.sourceFile = {}; }],
		["backend bytes did not actually open in classroom", "SAME_COURSE_FILE_OPEN_UNPROVED", x => { x.preview.actuallyOpened = false; }],
		["preview belonged to a different DSH owner", "SAME_COURSE_FILE_OPEN_UNPROVED", x => { x.preview.dshPeer = {}; }],
		["preview loaded a different course", "SAME_COURSE_FILE_OPEN_UNPROVED", x => { x.preview.courseId = "chat_2_1234abcd"; }],
		["preview altered the bytes", "SAME_COURSE_FILE_OPEN_UNPROVED", x => { x.preview.bytes = Buffer.from("lookalike"); }],
		["course creation without official default had a write", "UNCONFIGURED_NATIVE_DEFAULT_NOT_CLOSED", x => { x.denial.missingOfficialDefault.coursesWritten = 1; }],
		["unauthorized read was admitted", "FOREIGN_SCOPE_NOT_CLOSED", x => { x.denial.noCapabilityStatus = 200; }],
		["unowned write mutated old data", "FOREIGN_SCOPE_NOT_CLOSED", x => { x.denial.foreignStateUnchanged = false; }],
		["missing DSH escaped to legacy", "MISSING_DSH_NOT_FAIL_CLOSED", x => { x.missingDsh.legacyDispatches = 1; }],
		["negative used a different artifact core", "MISSING_DSH_NOT_FAIL_CLOSED", x => { x.missingDsh.artifact.exeSha256 = "0".repeat(64); }],
		["cleanup only observed the window", "OWNED_CLEANUP_UNPROVED", x => { x.cleanup.ownedProcessTreeEmpty = false; }],
	];
	for (const [name, reason, alter] of contrasts) await t.test("rejects " + name, () => {
		const sample = contractFixture();
		alter(sample.observations);
		assert.throws(() => verifyContract(sample.artifact, sample.observations), {
			message: "Windows private Beta product acceptance: " + reason,
		});
	});
	if (process.platform !== "win32" || process.arch !== "x64") {
		assert.throws(() => verifyWindowsPrivateBetaProductAcceptance(artifact, observations), {
			message: "Windows private Beta product acceptance: NATIVE_WINDOWS_RUN_REQUIRED",
		});
	}
});
