"use client";

import { useMemo } from "react";
import { parsePracticeOptions, practiceSelection } from "@/src/core";
import { ToolContentResponse } from "./ai-elements/message";
import { HostMarkdown } from "./host-markdown";
import { QC_OPTION_LIST, QuestionOptionRow } from "./question-option-presentation";
import { useUiText } from "./ui-language";
import { useChoiceWalk } from "./choice-walk";

export { isPracticeFillBlank } from "@/src/core";

export function PracticeAnswer({ statement, value, onChange, focusInput, retestMultiple }: {
	statement: string;
	retestMultiple?: boolean;
	value: string;
	onChange: (value: string) => void;
	focusInput: () => void;
}) {
	const uiText = useUiText();
	const problem = useMemo(() => {
		const parsed = parsePracticeOptions(statement);
		// Native teaching quizzes carry the choice mode separately. Their stem
		// may never say "select all", even when several choices are correct.
		if (!parsed || parsed.kind === "bank" || typeof retestMultiple !== "boolean") return parsed;
		return { ...parsed, kind: retestMultiple ? "multiple" as const : "single" as const };
	}, [statement, retestMultiple]);
	const selection = problem && practiceSelection(problem, value);
	const multiple = problem?.kind === "multiple";
	const walk = useChoiceWalk("button[data-practice-option]", {
		loop: true,
		onMove: button => {
			const answer = button.getAttribute("data-practice-option");
			// Explicit activation hands focus to the editor. An arrow only
			// edits the answer line so the next arrow still reaches the group.
			if (answer && selection) onChange(selection.choose(answer));
		},
	});
	// Use the teaching dock's stacked presentation. Keep the original
	// labels inside each option, with no second set of generated letters.
	return <>
		<div className="mb-3 font-medium"><ToolContentResponse className="lh-question-text">{problem?.prompt ?? statement}</ToolContentResponse></div>
		{problem && selection && <div
			role={multiple ? "group" : "radiogroup"}
			onKeyDown={multiple ? undefined : walk}
			aria-label={multiple ? uiText("多选") : problem.kind === "bank" ? uiText("填空") : uiText("单选")}
			className={QC_OPTION_LIST}
		>
			{problem.options.map(({ answer, label }, i) => <QuestionOptionRow
				key={answer}
				data-practice-option={answer}
				tabIndex={multiple ? undefined : (selection.selected.size ? selection.selected.has(answer) : i === 0) ? 0 : -1}
				multiple={multiple}
				selected={selection.selected.has(answer)}
				className="min-w-0 cursor-pointer wrap-anywhere focus-visible:ring-2 focus-visible:ring-primary"
				onClick={() => {
					onChange(selection.choose(answer));
					focusInput();
				}}
			>
				<HostMarkdown className="lh-question-text" text={label} passiveLinks />
			</QuestionOptionRow>)}
		</div>}
		{problem?.afterOptions && <div className="mt-3 font-medium">
			<ToolContentResponse className="lh-question-text">{problem.afterOptions}</ToolContentResponse>
		</div>}
	</>;
}
