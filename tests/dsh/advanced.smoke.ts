import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";
import { activeProblemOccurrenceOf } from "../../src/core/native-messages.ts";
import type { CreatorTurn, MasteryEntry } from "../../src/core/dsh-workspace.ts";

async function until(check: () => Promise<boolean>, label: string) {
	for (let i = 0; i < 130; i++) { if (await check()) return; await wait(150); }
	throw new Error(label);
}

test("packaged DSH · independent assistant, practice interlude, evidence across workspaces, explicit file reference",
	{ timeout: 200000 }, async t => {
	let work = 0, practice = 0, creator = 0, transfer = 0;
	let notebookInput = "", denial = 0;
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	async function* completed() {
		yield { content: "后台生成" };
		paused.resolve();
		await resume.promise;
		yield { content: "完成，文件是 辅助图.html" };
	}
	const fixture = await tutorFixture(t, n => {
		const r = fixture.requests[n - 1]!;
		const has = (name: string) => r.tools?.some(x => x.function.name === name);
		const text = JSON.stringify(r.messages);
		if (r.model === "drawing" && text.includes("拒绝写入演示")) {
			if (++denial === 1) return { name:"write", input:{ file_path:"不应写入.md", content:"denied", sandbox_permissions:"workspace-write",
				justification:"拒绝写入演示" } };
			return "助教自称已完成。";
		}
		if (r.model === "drawing") {
			if (++work === 1) return { name: "write", input: { file_path: "辅助图.html", content: "<h1>导数</h1>" } };
			return { stream: completed() };
		}
		if (has("write") && text.includes("修改辅助图")) {
			if (++creator === 1) return { name: "write", input: { file_path:"辅助图.html", content: "<h1>导数与机器学习</h1>" } };
			return "临时工作已完成";
		}
		if (text.includes("上课后整理练习")) {
			notebookInput = text;
			return "## 本节练习\n\n在提示后求出了导数。";
		}
		if (has("problem")) switch (++practice) {
			case 1: return { name: "problem", input: { mode: "recall", statement: "仅在高数课出现的练习。求 x² 在 2 处的导数。",
				modelSolution: "标准解保密标识：对 x² 求导，得 2x，代入 2 得 4。", target: ["n_derivative"] } };
			case 2: return "可以先写出幂函数的求导公式。";
			case 3: return { name: "conclude", input: { outcome: "solvedWithHints", verdict:"计算正确。", rung: "R1", retest:false, missClass:null } };
			default: return "提示后完成本题。";
		}
		transfer++;
		return "我们按最近的练习来复习。";
	});
	t.after(() => resume.resolve());
	const { requests, home, endpoint } = fixture;
	const { base, headers, api, workspace, data, restart, select } = await desktopFixture(t, fixture);
	const high = resolve(home, "高数"), ml = resolve(home,"机器学习");
	await Promise.all([mkdir(high), mkdir(ml), mkdir(resolve(data, "graph"), { recursive:true })]);
	const a = await select(await realpath(high));
	const initial = await (await api("/api/dsh-providers")).json();
	const provider = "test-dsh";
	await api("/api/dsh-providers", { action:"add", provider, name:"本机课堂", api:"openai-completions",
		models:["main","drawing"], baseURL:endpoint, key:"local-fixture", revision:initial.revision });
	await api("/api/settings/models", { strong:{ model:{ provider,id:"main" } } }, "PUT");
	await workspace({ action:"flavor", role:"work", model:{ provider, model:"drawing" }, mode:"smart" });
	await workspace({ action:"output", space:a.id, output:"高数笔记" });
	const { id } = await (await api("/api/chats", { title:"导数练习", kind:"practice", workspace:{ permission:"workspace-write" } })).json();
	const node = { id:"n_derivative", name:"导数", statement:"只限高数课的图谱原文。", createdAt:new Date().toISOString(),
		provenance:[{chatId:id, messageId:""}], aliases:[] };
	await writeFile(resolve(data, "graph/nodes.jsonl"), JSON.stringify(node) + "\n");
	await restart();
	const turn = async (chatId: string, input: unknown) => {
		await (await api("/api/chat", { chatId, input })).body?.cancel();
		const wire = await (await api("/api/chats/" + chatId + "/stream")).text();
		assert.ok(!wire.includes('"type":"error"'), wire.slice(-600));
		assert.match(wire, /\[DONE\]/);
	};
	const record = async () => (await api("/api/chats/" + id)).json();
	const info = async () => (await workspace()).courses[id]!;
	assert.equal((await info()).mode, "smart");
	await turn(id, { type:"next" });
	const occurrence = activeProblemOccurrenceOf((await record()).messages);
	assert.ok(occurrence, "The desktop must retain the original problem card");
	assert.ok(requests[0]!.tools.some(x => x.function.name === "delegate_to_assistant"));
	assert.ok(!requests[0]!.tools.some(x => x.function.name === "write"));
	const answer = (text:string) => turn(id, { type:"thinking", problemCallId:occurrence.toolCallId, occurrence, text });
	const b = await select(await realpath(ml));
	assert.equal((await workspace()).active, b.id);
	await workspace({ action:"delegate", course:id, kind:"work", request:"顺便做一个辅助图，放在高数目录下。我继续答题。", fromConversation:true });
	await until(async () => work >= 2, "Background assistant never started its own tool turn");
	await paused.promise;
	assert.equal((await info()).lastAssistant, true);
	assert.equal((await workspace()).tasks[0]?.status,"running");
	assert.ok(!existsSync(resolve(ml, "辅助图.html")));
	assert.match(await readFile(resolve(high,"辅助图.html"),"utf8"), /导数/);
	assert.doesNotMatch(JSON.stringify(requests.find(r => r.model === "drawing")!.messages), /标准解保密标识/);
	await answer("高数独有答题标识，我卡住了，给一个提示。");
	assert.equal(practice,2);
	assert.equal((await info()).lastAssistant,undefined);
	resume.resolve();
	await until(async () => (await workspace()).tasks[0]?.status === "completed", "Assistant did not finish");
	assert.equal((await workspace()).tasks[0]?.file,"辅助图.html");
	await wait(450);
	assert.equal(practice,2, "A subtask must not wake the main agent");
	assert.equal(transfer,0);
	await workspace({ action:"course", course:id, nextLane:"create" });
	await workspace({ action:"creator", course:id, text:"一起修改辅助图" });
	const history = () => workspace<CreatorTurn[]>({ action:"creator-read", course:id });
	await until(async () => (await history()).at(-1)?.status !== "running", "Creator interlude did not end");
	assert.equal((await history()).at(-1)?.status, "completed", "Practice should stay parked while Creator edits. Calls " + creator);
	assert.ok(requests.some(r => r.model === "main" && JSON.stringify(r.messages).includes("后台生成完成")));
	assert.equal((await info()).lastLane,"create");
	assert.equal((await info()).nextLane,undefined);
	assert.match(await readFile(resolve(high,"辅助图.html"),"utf8"),/机器学习/);
	await restart();
	assert.deepEqual(activeProblemOccurrenceOf((await record()).messages),occurrence);
	await answer("答案为 4。");
	assert.equal(practice,4);
	assert.equal((await info()).lastLane,"learn");
	assert.equal(activeProblemOccurrenceOf((await record()).messages),null);
	const evidence = (space:string) => workspace<MasteryEntry[]>({ action:"mastery", space });
	const skill = (await evidence(a.id)).find(e => e.id === node.id);
	assert.equal(skill?.attempts.length,1);
	assert.equal(skill.attempts[0]?.practice,"solvedWithHints");
	assert.deepEqual(await evidence(b.id),[]);
	await workspace({ action:"delegate", course:id, kind:"notes", request:"上课后整理练习" });
	await until(async () => (await workspace()).tasks.some(t => t.kind === "notes" && t.status === "completed"), "Practice note did not finish");
	assert.match(notebookInput,/练习作答 高数独有答题标识/);
	assert.match(notebookInput,/练习结果 提示后完成/);
	assert.doesNotMatch(notebookInput,/标准解保密标识/);
	assert.equal(practice,4);
	assert.ok(JSON.stringify(await (await api("/api/graph?space=" + a.id)).json()).includes(node.id));
	assert.ok(!JSON.stringify(await (await api("/api/graph?space=" + b.id)).json()).includes(node.id));
	const next = await (await api("/api/chats", { title:"梯度下降" })).json();
	await turn(next.id, { type:"text", text:"我最近对导数掌握得怎么样？" });
	const transmitted = JSON.stringify(requests.at(-1)?.messages);
	assert.match(transmitted,/提示后完成/);
	assert.doesNotMatch(transmitted,/只限高数课|高数独有答题标识|仅在高数课|标准解保密标识|辅助图\.html/);
	assert.equal(transfer,1);
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ headless:true, channel:"chrome", defaultViewport:{ width:1280,height:860 } });
	const page = await browser.newPage();
	try {
		page.setDefaultTimeout(13000);
		await page.setRequestInterception(true);
		page.on("request", r => { if (new URL(r.url()).origin !== base) return void r.abort();
			void r.continue({ headers:{ ...r.headers(), ...headers } }); });
		await page.goto(base + "/chat/" + id);
		const editor = '[data-testid="composer"] [contenteditable="true"]';
		await page.waitForSelector('[data-testid="dsh-access"]');
		await page.waitForSelector(editor,{visible:true});
		await page.waitForNetworkIdle({ idleTime:400, concurrency:3 });
		await until(async () => (await workspace()).active === a.id, "A deep link must activate the pinned workspace");
		await page.click(editor);
		const count = requests.length;
		await page.keyboard.type("/permission read-only");
		await page.waitForSelector('[data-testid="composer"] button[aria-label="Send"]:enabled');
		assert.equal(await page.$eval(editor, el => el.textContent),"/permission read-only");
		await page.keyboard.press("Enter");
		await page.waitForSelector('[data-testid="dsh-permissions"]');
		await page.click('[data-testid="dsh-permissions"] button.primary');
		await until(async () => (await info()).permission === "read-only", "Slash command not applied");
		await page.waitForSelector('[data-testid="dsh-permissions"]', {hidden:true});
		await page.locator('[data-testid="dsh-files"]').click();
		await page.waitForSelector(".ds-file");
		await page.$$eval(".ds-file", buttons => (buttons.find(b => b.textContent?.includes("辅助图")) as HTMLButtonElement).click());
		await page.waitForSelector('[data-testid="dsh-reference"]');
		await page.click('[data-testid="dsh-reference"]');
		await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes("辅助图.html"),{},editor);
		assert.equal(requests.length,count);
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({path:resolve(process.env.LH_DSH_SCREENSHOTS,"classroom-reference.png") as "classroom-reference.png"});
	} catch (error) {
		t.diagnostic((await page.evaluate(() => document.body.innerText)).slice(-580));
		if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({path:resolve(process.env.LH_DSH_SCREENSHOTS,"advanced-error.png") as "advanced-error.png"});
		throw error;
	} finally { await browser.close(); }
	// A denied call cannot become a successful file card even if a
	// subsequent model response claims the task was completed.
	const beforeDenial = transfer;
	await workspace({ action:"delegate", course:id, kind:"work", request:"拒绝写入演示" });
	await until(async () => (await workspace()).approvals.some(a => a.task), "No assistant approval");
	const approval = (await workspace()).approvals.find(a => a.task)!;
	await workspace({ action:"approval", session:approval.sessionId, requestId:approval.requestId, allow:false });
	const refused = async () => (await workspace()).tasks.find(t => t.id === approval.task)!;
	await until(async () => ["completed","failed","review"].includes((await refused()).status), "Denial did not settle");
	assert.equal(existsSync(resolve(high,"不应写入.md")),false);
	assert.equal((await refused()).status,"failed");
	assert.equal((await refused()).file, undefined);
	assert.equal(transfer,beforeDenial);
	t.diagnostic("One handed-off write, concurrent practice, direct Creator edit, restored problem, evidence-only cross-course transfer and a local command.");
});
