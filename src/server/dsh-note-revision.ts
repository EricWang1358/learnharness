/**
 * A note update is one model turn. Revisit time-sensitive statements in the
 * whole saved note, even when the chat delta starts much later. Re-send only
 * those lines on a warm session. Use the immutable pre-update line numbers,
 * not a search for the first occurrence of a repeated progress heading.
 */
const progressHeading = /(?:当前|最新|本课|课程|学习|练习|复测|阶段)(?:进度|进展|状态)|待(?:巩固|讨论|补足|补齐|补部分)|^(?:进度|进展|待办|当前题目|课程安排|需要补足|本轮复习|学习计划|后续路线|下次|接下来|(?:current )?(?:status|progress|next steps?)\b)/iu;
const pending = /待(?:[完解补讲学答复验确]|系统补齐)|尚未|暂未|仍未|还[没未]|未(?:开始|作答|解决|结课|完成)|(?:仍|还)需(?:要)?(?:巩固|验证|补|继续)/u;
const checkpoint = /截至|出题工具|任务已派|结课|本课结束|还剩|剩余原题|累计需要提示|下一题|下(?:一|节)课|已完成.{0,10}题|(?:目前|当前).{0,6}题/u;
const timing = /(?:本轮|目前|当前|接下来|后续|本课|本节|学生)(?:已|还|暂|正在|将要|需要|继续|讲解|第\s*\d)|\b(?:still pending|not yet|in progress|lesson complete|so far|to do|up next)\b/iu;
const current = /^> \*\*(?:最新进展|Progress) · \d{4}-\d\d-\d\d \d\d:\d\d\*\* [^\n]+(?:\n\n|$)/u;
const command = /^\[\[\s*(进展|追加|修订|删除)\s*(\d*)\s*\]\]\s*(.*)$/u;

// Markdown examples may themselves demonstrate an unfinished state or the
// patch format. Never offer their lines as editable prose or parse commands
// in them. Tables, indented code and block quotes stay together.
function proseLines(lines: string[], visit: (line: string, index: number) => void) {
	let fence = "";
	for (const [i, line] of lines.entries()) {
		if (fence) {
			const end = line.trim();
			if (end.startsWith(fence) && !end.replaceAll(fence[0]!, "")) fence = "";
			continue;
		}
		const open = /^ {0,3}(\x60{3,}|~{3,}|\$\$)/u.exec(line);
		if (open) {
			if (open[1] !== "$$" || line.trim() === "$$") fence = open[1]!;
			continue;
		}
		if (/^(?: {4}|\t|\s*>)/u.test(line)) continue;
		visit(line, i);
	}
}

export function noteBody(text: string) {
	return text.replaceAll("\r\n", "\n").trim().replace(current, "");
}

export function reviewNote(previous: string) {
	const text = previous.replaceAll("\r\n", "\n").trim();
	const body = noteBody(text);
	const lines = body.split("\n");
	const targets = new Map<number, string>();
	let progress = false;
	let tableEnd = 0;
	proseLines(lines, (line, i) => {
		if (i < tableEnd || !line.trim()) return;
		if (/^[-*_]{3,}$/u.test(line)) { progress = false; return; }
		const heading = /^ {0,3}#{1,6}\s+(.+)$/u.exec(line) ?? /^\*\*(.+?)\*\*[：:]?\s*$/u.exec(line);
		if (heading) progress = progressHeading.test(heading[1]!.replaceAll("*", ""));
		// One table is one unit, including the Markdown alignment row.
		if (/^\s*\|/u.test(line)) {
			tableEnd = i + 1;
			while (tableEnd < lines.length && /^\s*\|/u.test(lines[tableEnd]!)) tableEnd++;
			line = lines.slice(i, tableEnd).join("\n");
		}
		if (progress || pending.test(line) || checkpoint.test(line) || timing.test(line) || progressHeading.test(line))
			targets.set(i + 1, line);
	});
	const prior = text.match(current)?.[0]?.trim();
	// Never expose a partial source passage as a replacement target. Reserve
	// room in the existing note budget for the history on a cold start.
	// A verbose plan near the start must not displace the latest checkpoint
	// at the end. Fill from both ends, then present in document order.
	const entries = [...targets].map(([n, line]) => ({ n, text: "[" + n + "] " + line }));
	const header = prior?.slice(0, 1000) ?? "";
	let space = 12000 - header.length;
	const include = (index: number) => {
		const entry = entries[index]!;
		if (entry.text.length + 1 > space) targets.delete(entry.n);
		else space -= entry.text.length + 1;
	};
	for (let first = 0, last = entries.length - 1; first <= last; first++, last--) {
		include(last);
		if (first !== last) include(first);
	}
	const review = [header, ...entries.filter(e => targets.has(e.n)).map(e => e.text)].filter(Boolean).join("\n");
	return { previous, lines, targets, prior, review };
}

export type NoteReview = ReturnType<typeof reviewNote>;

function timeLabel(date: Date) {
	const pad = (n: number) => String(n).padStart(2, "0");
	return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
		" " + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

/** The latest checkpoint is replaced, never accumulated. The result is
 * plain Markdown. No edit commands or line numbers go into the file. */
export function reviseNote(review: NoteReview, answer: string, at: Date) {
	const text = answer.replaceAll("\r\n", "\n").trim();
	const lines = text.split("\n");
	const blocks: { name: string; target: number; index: number; inline: string }[] = [];
	proseLines(lines, (line, index) => {
		const match = command.exec(line.trim());
		if (match) blocks.push({ name: match[1]!, target: Number(match[2]), index, inline: match[3]! });
	});
	if (!blocks.length) return;
	const edits = new Map<number, string>();
	let progress = "", extra = "";
	for (const [i, block] of blocks.entries()) {
		const value = [block.inline, ...lines.slice(block.index + 1, blocks[i + 1]?.index)].join("\n").trim();
		if (block.name === "进展") progress = value.replace(/\s+/gu, " ");
		else if (block.name === "追加") extra = value;
		else {
			const n = block.target;
			if (!review.targets.has(n) || edits.has(n)) continue;
			if (block.name === "修订" && value) edits.set(n, value);
			if (block.name === "删除" && !value) edits.set(n, "");
		}
	}
	const updated: string[] = [];
	for (let i = 0; i < review.lines.length; i++) {
		const change = edits.get(i + 1);
		if (change === undefined) updated.push(review.lines[i]!);
		else {
			i += review.targets.get(i + 1)!.split("\n").length - 1;
			if (change) updated.push(change);
			// Consume a redundant blank only. A deleted last list item must
			// not join the list to the next paragraph or a Markdown divider.
			else if (!updated.at(-1) && review.lines[i + 1] === "") i++;
		}
	}
	const label = /[\u3400-\u9fff]/u.test(progress) ? "最新进展" : "Progress";
	const top = progress ? "> **" + label + " · " + timeLabel(at) + "** " + progress : review.prior;
	return { top, body: updated.join("\n").trim(), extra };
}
