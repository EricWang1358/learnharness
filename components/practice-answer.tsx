"use client";

import { useMemo } from "react";
import { parsePracticeOptions, practiceSelection } from "@/src/core";
import { ToolContentResponse } from "./ai-elements/message";
import { QC_OPTION_LIST, QuestionOptionRow } from "./question-option-presentation";
import { useUiText } from "./ui-language";

export { isPracticeFillBlank } from "@/src/core";

export function PracticeAnswer({ statement, value, onChange, focusInput }: {
	statement: string;
	value: string;
	onChange: (value: string) => void;
	focusInput: () => void;
}) {
	const uiText = useUiText();
	const problem = useMemo(() => parsePracticeOptions(statement), [statement]);
	const selection = problem && practiceSelection(problem, value);
	const multiple = problem?.kind === "multiple";
	// Use the teaching dock's stacked presentation. Keep the original
	// labels inside each option, with no second set of generated letters.
	return <>
		<div className="mb-3 font-medium"><ToolContentResponse className="lh-question-text">{problem?.prompt ?? statement}</ToolContentResponse></div>
		{problem && selection && <div
			role={multiple ? "group" : "radiogroup"}
			aria-label={multiple ? uiText("多选") : problem.kind === "bank" ? uiText("填空") : uiText("单选")}
			className={QC_OPTION_LIST}
		>
			{problem.options.map(({ answer, label }) => <QuestionOptionRow
				key={answer}
				data-practice-option={answer}
				multiple={multiple}
				selected={selection.selected.has(answer)}
				className="min-w-0 cursor-pointer wrap-anywhere focus-visible:ring-2 focus-visible:ring-primary"
				onClick={() => {
					onChange(selection.choose(answer));
					focusInput();
				}}
			>
				<ToolContentResponse className="lh-question-text">{label}</ToolContentResponse>
			</QuestionOptionRow>)}
		</div>}
		{problem?.afterOptions && <div className="mt-3 font-medium">
			<ToolContentResponse className="lh-question-text">{problem.afterOptions}</ToolContentResponse>
		</div>}
	</>;
}
