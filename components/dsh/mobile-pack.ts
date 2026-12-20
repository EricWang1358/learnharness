import {
	STUDY_PACK_FORMAT, STUDY_PACK_VERSION, normalizeStudyPack, type RetestQuestion, type StudyMaterial, type StudyQuestion,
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
