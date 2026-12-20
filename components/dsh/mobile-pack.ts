import {
	STUDY_PACK_FORMAT, STUDY_PACK_VERSION, normalizeStudyPack, practicePreview, readStudyReview, StudyPackError,
	type RetestQuestion, type RetestRef, type StudyMaterial, type StudyPack, type StudyQuestion,
} from "@/src/core";
import { retestProblem } from "./retest-problem";

/** Only question content crosses the device boundary. A prose solution is
 * not an answer key, and user attempts are never used as the answer. */
export function mobilePack(title: string, items: RetestQuestion[], materials: StudyMaterial[],
	references: boolean, recall: boolean) {
	const questions = items.map((item): StudyQuestion => {
		const problem = retestProblem(item);
		const choice = problem.choices.length > 1;
		return {
			prompt: problem.prompt,
			kind: !choice ? "write" : problem.bank ? "bank" : problem.multiple ? "multiple" : "single",
			...(item.context?.trim() && { context: item.context }),
			...(problem.after?.trim() && { after: problem.after }),
			...(choice && { choices: problem.choices }),
			...(references && problem.key && { key: problem.key }),
			...(references && item.solution?.trim() && { solution: item.solution }),
			...(recall && problem.thinkFirst && { recallFirst: true }),
		};
	});
	return normalizeStudyPack({ format: STUDY_PACK_FORMAT, version: STUDY_PACK_VERSION, title, questions, materials });
}

export function packFilename(title: string) {
	const stem = title.replace(/[^\p{L}\p{N}\p{M} _.-]+/gu, " ").trim().replace(/\s+/g, "-");
	return "LearnH-" + ([...stem].slice(0, 46).join("").replace(/[.-]+$/u, "") || "review") + ".json";
}

const states = { review: "需要再练", helped: "借助提示", unrated: "待核对", skipped: "已跳过", remaining: "未作答" };
type PhoneStatus = keyof typeof states | "passed";

/** Validate the original portable file and order before interpreting positions.
 * The marker is a study aid, never proof that the learner has passed. */
export async function phoneReview(pack: StudyPack, text: string): Promise<PhoneStatus[]> {
	if (!pack.questions.length) throw new Error("这份文件只有资料，请选择当时导出的 JSON 题单。");
	if (!crypto.subtle) throw new Error("当前环境无法核对题单，请在桌面应用里打开。");
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(pack))));
	const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
	if (text.length > 12_000 || text.split(/\r?\n/).filter(line => line.trimStart().startsWith("LearnH-1 ")).length !== 1)
		throw new Error("请粘贴一份完整清单，保留最后的 LearnH-1 匹配码。");
	const result = readStudyReview(text, digest, pack.questions.length);
	if (!result.every((s): s is PhoneStatus => !!s && (s === "passed" || Object.hasOwn(states, s))))
		throw new Error("请粘贴一份完整清单，保留最后的 LearnH-1 匹配码。");
	return result;
}

export type ReviewMatch = { id: string; position: number; prompt: string; label: string; remaining: boolean };

/** Rebuild each normalized question from a current, scoped retest. A title,
 * page index or a phrase from the prompt is not enough to identify a course.
 * The JSON and review text stay in this window. Never guess between duplicates. */
export function matchPhoneReview(pack: StudyPack, statuses: PhoneStatus[], refs: readonly RetestRef[], source: RetestQuestion[]) {
	if (refs.length !== source.length || statuses.length !== pack.questions.length)
		throw new Error("题目数量有变化，请重新选择。");
	const signature = (q: StudyQuestion) => JSON.stringify([q.kind, q.prompt, q.context, q.after, q.choices]);
	const local = new Map<string, number | null>();
	for (const [i, item] of source.entries()) {
		try {
			const key = signature(mobilePack("1", [item], [], false, false).questions[0]!);
			local.set(key, local.has(key) ? null : i);
		} catch (error) {
			// A local question too long for the phone cannot be in an export.
			if (!(error instanceof StudyPackError)) throw error;
		}
	}
	const seen = new Set<string>();
	for (const q of pack.questions) {
		const key = signature(q);
		if (seen.has(key)) local.set(key, null);
		seen.add(key);
	}
	const matches: ReviewMatch[] = [];
	for (const [i, q] of pack.questions.entries()) {
		const state = statuses[i];
		if (!state || state === "passed") continue;
		const pos = local.get(signature(q));
		if (pos == null) continue;
		if (q.key || q.solution) {
			try {
				const original = mobilePack("1", [source[pos]!], [], true, false).questions[0]!;
				if (JSON.stringify(original.key) !== JSON.stringify(q.key) || original.solution !== q.solution) continue;
			} catch (error) {
				if (!(error instanceof StudyPackError)) throw error;
				continue;
			}
		}
		matches.push({ id: refs[pos]!.id, position: i + 1, label: states[state], prompt: practicePreview(q.prompt), remaining: state === "remaining" });
	}
	return matches;
}
