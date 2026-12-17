import assert from "node:assert/strict";
import test from "node:test";
import { LessonExplanation } from "../../runtime/dsh/teaching.ts";

test("a teaching check asks once for missing prose, even when the model believes it already taught", () => {
	const lesson = new LessonExplanation();
	lesson.observe("   ");
	lesson.beforeQuestion("quiz", { type: "predict" });
	assert.throws(() => lesson.beforeQuestion("quiz", { type: "check" }), /No visible lesson text/);
	lesson.beforeQuestion("quiz", { type: "check" });
	lesson.start();
	lesson.observe("Actual teaching");
	lesson.beforeQuestion("explain", { type: "check" });
	lesson.start();
	assert.throws(() => lesson.beforeQuestion("explain", { type: "check" }), /No visible lesson text/);
});
