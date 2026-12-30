import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

const editor = '[data-attachment-composer] [contenteditable="true"]';
const strip = '[data-testid="pending-images"]';
const warning = '[data-testid="opening-image-model"]';

test("DSH screenshot opening preserves the draft through a model switch and sends images once", {
	timeout: 130_000, skip: process.env.LH_DSH_BROWSER_TEST !== "1" && "Requires Chrome with LH_DSH_BROWSER_TEST=1",
}, async t => {
	const fixture = await tutorFixture(t, index => {
		const request = fixture.requests[index - 1]!;
		if (!JSON.stringify(request.messages).includes('"image_url"')) return "截图练习";
		if (request.tools?.some(tool => tool.function.name === "problem")) return {
			name: "problem", input: { mode: "recall", statement: "根据截图，2 + 3 的结果是多少？", modelSolution: "5" },
		};
		return "已读取截图中的算式。";
	});
	const { base, headers, api, select } = await desktopFixture(t, fixture);
	const root = resolve(fixture.home, "截图开练");
	await mkdir(root);
	await select(await realpath(root));
	const provider = "local-screen";
	const models = ["screen-text", "screen-vision"];
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", {
		action: "add", provider, name: "Local", revision, api: "openai-completions", models, vision: true,
		modelDetails: [{ id: models[0], input: ["text"] }, { id: models[1], input: ["text", "image"] }],
		baseURL: fixture.endpoint, key: "local-fixture",
	});
	const slot = { model: { provider, id: models[0] } };
	await api("/api/settings/models", { strong: slot, cheap: slot }, "PUT");
	await api("/api/settings/general", { uiLanguage: "zh" }, "PUT");
	const { default: puppeteer } = await import("puppeteer-core");
	const browser = await puppeteer.launch({ channel: "chrome", headless: true, defaultViewport: { width: 1366, height: 900 } });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(20_000);
		const created: unknown[] = [];
		let holdReads = false;
		const held: (() => void)[] = [];
		const sent: { type: string; text: string; images?: { mimeType: string; data: string }[] }[] = [];
		await page.setRequestInterception(true);
		page.on("request", request => {
			const url = new URL(request.url());
			if (url.origin !== base) return void request.abort();
			if (request.method() === "POST") {
				if (url.pathname === "/api/chats") created.push(JSON.parse(request.postData()!));
				if (url.pathname === "/api/chat") sent.push(JSON.parse(request.postData()!).input);
			}
			const resume = () => void request.continue({ headers: { ...request.headers(), ...headers } });
			if (holdReads && request.method() === "GET" && url.pathname === "/api/models") held.push(resume);
			else resume();
		});
		const capture = async (name: string) => {
			if (process.env.LH_DSH_SCREENSHOTS) await page.screenshot({
				path: resolve(process.env.LH_DSH_SCREENSHOTS, "opening-" + name + ".png") as `${string}.png`,
			});
		};
		const paste = async (text = "") => {
			await page.click(editor);
			const image = await page.$eval(editor, (element, message) => {
				const canvas = document.createElement("canvas");
				canvas.width = 360;
				canvas.height = 160;
				const context = canvas.getContext("2d")!;
				context.fillStyle = "#fafaf8";
				context.fillRect(0, 0, canvas.width, canvas.height);
				context.fillStyle = "#212831";
				context.font = "bold 60px sans-serif";
				context.fillText("2 + 3 = ?", 50, 100);
				const data = canvas.toDataURL("image/png").split(",")[1]!;
				const transfer = new DataTransfer();
				if (message) transfer.setData("text/plain", message);
				transfer.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], "题目.png", { type: "image/png" }));
				element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
				return data;
			}, text);
			await page.waitForFunction(selector => document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 360, {}, strip + " img");
			assert.equal(await page.$$eval(strip + " img", images => images.length), 1);
			return image;
		};
		for (const [index, [path, text, label]] of ([
			["/chat/new?mode=practice", "", "practice"],
			["/chat/new", "讲讲图里这道题", "teach"],
			["/", "带我练习图中的题目", "graph"],
		] as const).entries()) {
			await page.goto(base + path);
			await page.waitForSelector(editor, { visible: true });
			await page.waitForSelector('[data-testid="dsh-access"]');
			await page.waitForFunction(() => document.querySelector('[data-testid="stats-model"]')?.textContent?.includes("screen-"));
			if (label === "graph") await page.click('[data-testid="home-mode-practice"]');
			if (!index) {
				await paste();
				await page.click(strip + " li button:first-child");
				await page.waitForSelector('[data-testid="mermaid-overlay-close"]', { visible: true });
				await page.click('[data-testid="mermaid-overlay-close"]');
				await page.click(strip + " li button:last-child");
				await page.waitForSelector(strip, { hidden: true });
				assert.equal(await page.$eval('[data-attachment-composer] button[type="submit"]', b => b.hasAttribute("disabled")), true);
			}
			const image = await paste(text);
			if (!index) {
				await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes("不支持识图"), {}, warning);
				assert.match(await page.$eval(warning, el => el.textContent), /screen-text.*不支持识图/);
				await capture("unsupported");
				await page.keyboard.press("Enter");
				await page.waitForSelector('[data-testid="model-menu"]', { visible: true });
				await page.locator('[data-testid="model-option-screen-vision"]').click();
			}
			// Opening the picker temporarily hides the warning. Wait for the
			// saved Strong pin and the subsequent catalog refresh before Enter.
			await page.waitForFunction(selector =>
				document.querySelector('[data-testid="stats-model"]')?.textContent?.includes("screen-vision")
				&& !document.querySelector('[data-testid="model-menu"]')
				&& !document.querySelector(selector), {}, warning);
			if (!index) assert.equal(fixture.requests.length, 0);
			assert.equal(created.length, index, "pasting or changing model must not create courses");
			assert.equal(sent.length, index, "only explicit send submits the screenshot");
			assert.equal(await page.$eval(editor, element => element.textContent), text);
			assert.equal(await page.$eval(strip + " img", image => image.getAttribute("alt")), "题目.png");
			if (label === "teach") {
				// Keep the pasted image first. The explicit picker adds a long
				// screenshot to the same draft without inserting its path.
				await page.$eval('[data-testid="attach-images-input"]', async node => {
					const canvas = document.createElement("canvas");
					canvas.width = 960;
					canvas.height = 12000;
					const context = canvas.getContext("2d")!;
					for (const [i, color] of ["#f6eaea", "#eaf6ea", "#eaeaf6"].entries()) {
						context.fillStyle = color;
						context.fillRect(0, 4000 * i, 960, 4000);
						context.fillStyle = "#202020";
						context.font = "32px sans-serif";
						context.fillText("第 " + (i + 1) + " 题   2 + 3 = ?", 40, 4000 * i + 180);
					}
					const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), "image/png"));
					const transfer = new DataTransfer();
					transfer.items.add(new File([blob], "长截图.png", { type: "image/png" }));
					(node as HTMLInputElement).files = transfer.files;
					node.dispatchEvent(new Event("change", { bubbles: true }));
				});
				const badge = '[data-testid="long-image-badge"]';
				const parts = '[data-testid="long-image-scroll"] figure img';
				await page.locator(badge).click();
				assert.equal(await page.$eval('[data-testid="long-image-original"]', b => b.getAttribute("aria-pressed")), "true");
				await page.locator('[data-testid="long-image-split"]').click();
				await page.waitForFunction(selector => {
					const images = Array.from(document.querySelectorAll<HTMLImageElement>(selector));
					return images.length === 3 && images.every(img => img.naturalWidth === 960 && img.naturalHeight === 4040);
				}, {}, parts);
				await capture("long-preview");
				await page.locator('[data-testid="long-image-apply"]').click();
				await page.waitForSelector('[data-testid="long-image-preview"]', { hidden: true });
				assert.match(await page.$eval(badge, el => el.textContent), /已分 3 段/);
				assert.equal(await page.$eval(editor, element => element.textContent), text);
				assert.equal(created.length, index);
				assert.equal(sent.length, index);
			}
			await capture(label + "-draft");
			// A second signal from the embedded DSH runtime can invalidate
			// the just-saved slot right as the learner presses Enter.
			if (label !== "teach") {
				// The graph keeps several event streams open. Only this GET
				// needs to be pending when the two Enter presses arrive.
				holdReads = true;
				await Promise.all([
					page.waitForRequest(request => request.method() === "GET" && request.url() === base + "/api/models"),
					page.evaluate(() => window.dispatchEvent(new CustomEvent("lh:settings-saved", { detail: { section: "keys" } }))),
				]);
				await page.waitForSelector(warning);
			}
			await page.focus(editor);
			await page.keyboard.press("Enter");
			if (holdReads) {
				await page.keyboard.press("Enter");
				assert.equal(await page.$('[data-testid="model-menu"]'), null, "a pending check must not steal focus");
				assert.equal(created.length, index);
				assert.equal(sent.length, index);
				assert.ok(held.length);
				holdReads = false;
				for (const resume of held.splice(0)) resume();
			}
			await page.waitForFunction(() => /^\/chat\/(?!new$)[\w-]+$/.test(location.pathname));
			if (label === "teach") await page.waitForFunction(() => document.body.innerText.includes("已读取截图中的算式"));
			else await page.waitForSelector('[data-testid="practice-thinking-field"]', { visible: true });
			await capture(label + "-sent");
			assert.equal(created.length, index + 1);
			if (!text) assert.equal((created[index] as { title: string }).title, "截图练习");
			assert.ok(!Object.hasOwn(created[index] as object, "openingText"));
			assert.equal(sent.length, index + 1);
			assert.ok(!JSON.stringify(created).includes(image), "no image in the course title or creation payload");
			assert.ok(!page.url().includes(image) && !await page.evaluate(data => JSON.stringify(sessionStorage).includes(data), image));
			assert.equal(sent[index]!.type, "text");
			assert.equal(sent[index]!.text, text);
			const submitted = sent[index]!.images!;
			assert.deepEqual(submitted[0], { mimeType: "image/png", data: image, type: "image" });
			assert.equal(submitted.length, label === "teach" ? 4 : 1);
			if (label === "teach") {
				assert.ok(submitted.slice(1).every(part => part.mimeType === "image/png"));
				assert.equal(new Set(submitted.map(part => part.data)).size, 4);
				assert.ok(!submitted.some(part => page.url().includes(part.data) || JSON.stringify(created).includes(part.data)));
			}
			const visual = fixture.requests.filter(request => JSON.stringify(request.messages).includes('"image_url"'));
			assert.equal(visual.length, index + 1);
			assert.equal(visual[index]!.model, "screen-vision");
			assert.equal(JSON.stringify(visual[index]!.messages).split('"image_url":').length - 1, submitted.length);
			assert.match(JSON.stringify(visual[index]!.messages), /data:image\/.+;base64,/);
		}
	} finally {
		await browser.close();
	}
});
