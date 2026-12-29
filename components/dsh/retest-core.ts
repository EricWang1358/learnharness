// Shared by Main and both DSH clients. Keep this module independent of
// Next.js, the desktop tool schemas and the private course database.
export type RetestProblem = {
	prompt: string;
	after?: string;
	choices: string[];
	multiple: boolean;
	bank?: boolean;
	thinkFirst: boolean;
	key?: number[];
};

/** Only hide standalone choices. A word bank, a missing passage or references
 * to the choices make blind recall a different (sometimes impossible) task. */
function dependsOnOptions(stem: string) {
	return /下列|如下|以下|下[面述]|上[面述]|各项|选出|选项|(?:哪|何)(?:个|一|几|些|种|项|组|条|句|对|段|类|款|位)|[是为]哪|说法|[对错]误?的是|不?(?:正确|合理|恰当|符合|成立|合适)的(?:是|有)|多选|不定项|判断题|正误|是非题|\b(?:which|following|below|above|choices?|options?|select|choose|true or false)\b/i.test(stem);
}

export function makeRetestProblem(input: Omit<RetestProblem, "thinkFirst">, context?: string): RetestProblem {
	const { choices, prompt, multiple, bank, after } = input;
	const thinkFirst = choices.length > 1 && !multiple && !bank && !!prompt.trim() &&
		!dependsOnOptions([context, prompt, after].join("\n"));
	return { ...input, thinkFirst };
}

export function retestResponse(problem: RetestProblem, selected: number[], text: string) {
	return [...problem.choices.filter((_, i) => selected.includes(i)), text.trim()].filter(Boolean).join("\n");
}
