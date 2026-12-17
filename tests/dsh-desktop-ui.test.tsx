import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import { LanguagePicker, LanguageProvider } from "../components/ui-language.tsx";
import { localize } from "../components/ui-messages.ts";
import { ModeChoice } from "../components/dsh/course-controls.tsx";
import { TaskMarkdown, Traces } from "../components/dsh/task-list.tsx";
import { createDictationLanguageStore } from "../components/dictation-preference.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";

test("language changes across controls, never in Markdown or dictation preferences", () => {
	for (const language of ["zh", "en"] as const) {
		const record = sanitizeUserSettings({ version: 1, general: { uiLanguage: language }, dictation: { language: "fr" } });
		assert.equal(resolveSettings(record).general.uiLanguage, language);
		assert.equal(resolveSettings(record).dictation.language, "fr");
		const markup = render(<LanguageProvider initial={language}>
			<LanguagePicker save={async () => true} />
			<ModeChoice value="learn" onChange={() => {}} />
			<TaskMarkdown text={"**Settings 设置**"} />
		</LanguageProvider>);
		assert.ok(markup.includes(language === "zh" ? "纯净带学" : "Guided learning"));
		assert.ok(markup.includes(language === "zh" ? "界面语言" : "Interface language"));
		assert.match(markup, /data-streamdown="strong">Settings 设置<\/span>/);
		assert.equal(localize("toString", language), "toString");
	}
	assert.equal(resolveSettings(null).general.uiLanguage, "zh");
});

test("assistant Markdown renders a real table, list and code. Tools stay grouped and closed", () => {
	const answer = render(<TaskMarkdown text={"| 目录 | 内容 |\n| --- | --- |\n| `book/` | Java |\n\n- First\n- Second\n\n![image](https://example.org/1.png)"} />);
	assert.match(answer, /<table>/);
	assert.match(answer, /<td[^>]*>/);
	assert.match(answer, /<code[^>]*>book\//);
	assert.match(answer, /<li[^>]*>First/);
	assert.doesNotMatch(answer, /<img/);
	const toolRows = Array.from({ length: 12 }, (_, i) => ({ callId: String(i), tool: "pwsh", phase: "end" as const, text: "line", isError: i === 2, timestamp: 0 }));
	const markup = render(<Traces traces={toolRows} />);
	assert.equal((markup.match(/data-testid="dsh-traces"/g) ?? []).length, 1);
	assert.match(markup, /工具调用 · 12/);
	assert.match(markup, /1 失败/);
	assert.doesNotMatch(markup, /<details[^>]* open/);
	assert.equal(render(<Traces traces={[]} />), "");
});

test("missing voice sources cannot switch to another service", async () => {
	let engines = ["sensevoice", "groq"];
	const store = createDictationLanguageStore(async () => Response.json({
		settings: { version: 1 }, dictationEngine: "sensevoice", availableEngines: engines,
	}));
	assert.equal((await store.confirmRecordingConfig())?.engine, "sensevoice");
	engines = ["groq"];
	assert.equal(await store.confirmRecordingConfig(), null);
	assert.equal(store.getSnapshot().selectedEngine, null);
	assert.deepEqual(store.getSnapshot().availableEngines, ["groq"]);
});
