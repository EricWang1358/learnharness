import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { setupPlugins } from "../scripts/setup-plugins.mjs";

function fixture(run: (root: string, plugin: (id: string, sdk?: boolean, lock?: boolean) => void) => void) {
	const root = mkdtempSync(path.join(tmpdir(), "lh-plugin-setup-"));
	mkdirSync(path.join(root, "plugins"));
	try {
		run(root, (id, sdk = false, lock = true) => {
			const directory = path.join(root, "plugins", id);
			mkdirSync(directory, { recursive: true });
			writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: sdk ? { sdk: "generate-types" } : {} }));
			if (lock) writeFileSync(path.join(directory, "package-lock.json"), "{}");
		});
	} finally { rmSync(root, { recursive: true, force: true }); }
}

test("plugin setup generates SDKs before locked installs in deterministic source-package order", () => {
	fixture((root, plugin) => {
		plugin("z-types", true); plugin("a-javascript");
		mkdirSync(path.join(root, "plugins", "not-a-package"));
		mkdirSync(path.join(root, "data", "plugins", "learner-installation"), { recursive: true });
		const calls: { args: string[]; cwd: string }[] = [];
		setupPlugins(root, { run: (args: string[], cwd: string) => { calls.push({ args, cwd }); } });
		assert.deepEqual(calls, [
			{ args: ["ci"], cwd: path.join(root, "plugins", "a-javascript") },
			{ args: ["run", "sdk"], cwd: path.join(root, "plugins", "z-types") },
			{ args: ["ci"], cwd: path.join(root, "plugins", "z-types") },
		]);
		assert.ok(calls.every(call => !call.args.some(arg => ["build", "install", "test"].includes(arg))), "Setup never builds, copies, enables or runs plugins");
	});
});

test("plugin setup refuses missing lockfiles before starting any installs", () => {
	fixture((root, plugin) => {
		plugin("a-valid", true); plugin("z-unlocked", false, false);
		const calls: unknown[] = [];
		assert.throws(() => setupPlugins(root, { run: (...args: unknown[]) => { calls.push(args); } }), /z-unlocked.*package-lock\.json/);
		assert.deepEqual(calls, []);
	});
});

test("plugin setup stops at a failed SDK generation rather than installing that or later packages", () => {
	fixture((root, plugin) => {
		plugin("a-types", true); plugin("z-later");
		const calls: string[][] = [];
		assert.throws(() => setupPlugins(root, { run: (args: string[]) => { calls.push(args); throw new Error("SDK failed"); } }), /SDK failed/);
		assert.deepEqual(calls, [["run", "sdk"]]);
	});
});

test("plugin setup stops at a failed locked install", () => {
	fixture((root, plugin) => {
		plugin("a-first"); plugin("z-later");
		const calls: string[][] = [];
		assert.throws(() => setupPlugins(root, { run: (args: string[]) => { calls.push(args); throw new Error("Locked install failed"); } }), /Locked install failed/);
		assert.deepEqual(calls, [["ci"]]);
	});
});

type WorkflowStep = { id?: string; run?: string; if?: string; uses?: string; with?: Record<string, unknown> };
type WorkflowJob = {
	name?: string;
	"runs-on"?: string;
	if?: string;
	needs?: string;
	env?: Record<string, string>;
	strategy?: unknown;
	steps?: WorkflowStep[];
};
type Workflow = { on?: unknown; permissions?: unknown; jobs: Record<string, WorkflowJob> };

const yaml = createRequire(import.meta.url)("js-yaml") as { load(source: string): Workflow };

function condition(step: WorkflowStep): string {
	return step.if?.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "") ?? "";
}

/** Inspect real job and step boundaries. A sub-package install is neither
 * a new job nor a root install. Preparations may run more often than a gate,
 * but cannot depend on a different condition. */
function assertRootGatePreparation(workflow: Workflow, filename: string) {
	const gates = new Set<string>();
	for (const [id, job] of Object.entries(workflow.jobs)) {
		const steps = job.steps ?? [];
		for (const [index, gate] of steps.entries()) {
			const kind = /^npm run (typecheck|build)$/.exec(gate.run?.trim() ?? "")?.[1];
			if (!kind) continue;
			gates.add(kind);
			const prior = steps.slice(0, index);
			const install = prior.findLastIndex(step => step.run?.trim() === "npm ci");
			const setup = prior.findLastIndex(step => step.run?.trim() === "npm run plugins:setup");
			const gateCondition = condition(gate);
			const coversGate = (step: WorkflowStep) => !/\b(?:always|failure|cancelled)\s*\(/.test(gateCondition) &&
				(!condition(step) || condition(step) === gateCondition);
			assert.ok(
				install >= 0 && setup > install && coversGate(prior[install]!) && coversGate(prior[setup]!),
				filename + ":" + id + ": clean-checkout " + kind + " requires a root npm ci, then plugin setup, on the same path",
			);
		}
	}
	assert.deepEqual([...gates].sort(), ["build", "typecheck"], filename + ": exercise both root gate types");
}

test("CI checks inspect actual jobs and distinguish a DSH install from a root install", () => {
	const install = { run: "npm ci" }, setup = { run: "npm run plugins:setup" };
	const nested = { run: "npm ci --prefix runtime/dsh" };
	const typecheck = { run: "npm run typecheck", if: "env.CI_SCOPE == 'full'" };
	const build = { run: "npm run build" };
	const prepare = (steps: WorkflowStep[]) => assertRootGatePreparation({
		jobs: { quality: { steps }, standalone: { steps: [install, setup, build] } },
	}, "fixture");
	prepare([install, setup, nested, typecheck]);
	prepare([install, { ...setup, if: "${{ env.CI_SCOPE == 'full' }}" }, nested, typecheck]);
	for (const steps of [
		[install, nested, typecheck], // No setup in this job; another job cannot prepare it.
		[nested, setup, typecheck], // A sub-package install isn't a root install.
		[install, typecheck, setup],
		[setup, install, typecheck],
		[install, { ...setup, if: "env.CI_SCOPE == 'docs'" }, typecheck],
	]) assert.throws(() => prepare(steps), /quality: clean-checkout typecheck requires/);
	assert.throws(() => assertRootGatePreparation({ jobs: { only: { steps: [install, setup, build] } } }, "fixture"),
		/exercise both root gate types/);
});

test("contributor and CI entry points prepare plugins before typechecking or building", () => {
	const root = path.resolve(import.meta.dirname, "..");
	const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
	assert.equal(pkg.scripts["plugins:setup"], "node scripts/setup-plugins.mjs");
	for (const workflow of ["ci.yml", "release.yml"]) {
		const source = readFileSync(path.join(root, ".github", "workflows", workflow), "utf8");
		assertRootGatePreparation(yaml.load(source), workflow);
	}
});

test("the contributor guide documents the exact plugin-setup command", () => {
	const root = path.resolve(import.meta.dirname, "..");
	const guide = readFileSync(path.join(root, "docs", "development.md"), "utf8");
	const validate = (source: string) => assert.match(
		source,
		/(?:^|[\s`])npm run plugins:setup(?=$|[\s`])/m,
		"the development guide must document npm run plugins:setup",
	);
	validate(guide);
	for (const wrong of ["", "npm run plugins:setup-other"]) {
		assert.throws(() => validate(guide.replaceAll("npm run plugins:setup", wrong)), /development guide must document/);
	}
});

test("the CI classifier proves docs-only against an exact merge tree and defaults otherwise", () => {
	const repo = path.resolve(import.meta.dirname, "..");
	const workflow = yaml.load(readFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "utf8"));
	const classify = workflow.jobs.scope?.steps?.find(step => step.id === "classify");
	const program = classify?.run?.match(/^node --input-type=module <<'NODE'\n([\s\S]+)\nNODE\s*$/)?.[1];
	assert.ok(program, "exercise the actual inline GitHub CI classifier");

	const root = mkdtempSync(path.join(tmpdir(), "lh-ci-scope-"));
	const checkout = path.join(root, "repo");
	const output = path.join(root, "output");
	// Git for Windows rejects Node's null device as a config file. Isolate
	// both user settings and hooks in the disposable fixture on every OS.
	const config = path.join(root, "gitconfig");
	const hooks = path.join(root, "hooks");
	const cleanEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
		GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", NODE_ENV: "test",
	};
	try {
		writeFileSync(config, "");
		mkdirSync(hooks);
		mkdirSync(checkout);
		const git = (...args: string[]) => execFileSync("git", [
			"-c", "user.name=CI scope fixture", "-c", "user.email=ci-scope@example.invalid",
			"-c", "core.hooksPath=" + hooks, "-c", "commit.gpgsign=false", ...args,
		], { cwd: checkout, env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		const put = (name: string, text: string) => {
			const file = path.join(checkout, name);
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, text);
		};
		git("init", "--quiet");
		put("README.md", "original");
		put("docs/guide.md", "published guide");
		put("src/lesson.ts", "original program");
		git("add", "--all");
		git("commit", "-qm", "fixture base");
		const base = git("rev-parse", "HEAD");

		function mergeFixture(edit: () => void, stage?: () => void) {
			git("checkout", "--quiet", "--detach", base);
			edit();
			git("add", "--all");
			stage?.();
			git("commit", "--allow-empty", "-qm", "fixture PR head");
			const head = git("rev-parse", "HEAD");
			const merge = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", base, "-p", head, "-m", "fixture merge");
			git("checkout", "--quiet", "--detach", merge);
			return { PR_BASE_SHA: base, PR_HEAD_SHA: head, PR_MERGE_SHA: merge };
		}
		function decide(refs: ReturnType<typeof mergeFixture>, event = "pull_request") {
			writeFileSync(output, "");
			const run = spawnSync(process.execPath, ["--input-type=module", "-"], {
				cwd: checkout,
				env: { ...cleanEnv, ...refs, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output },
				input: program, encoding: "utf8",
			});
			assert.equal(run.status, 0, run.stderr);
			return readFileSync(output, "utf8");
		}
		const full = "docs_only=false\n";
		const docs = mergeFixture(() => {
			put("README.md", "new prose");
			put("docs/plugin-api/reference.md", "generated reference");
		});
		assert.equal(decide(docs), "docs_only=true\n");
		assert.equal(decide({ ...docs, PR_BASE_SHA: docs.PR_HEAD_SHA }), full, "wrong parent");
		assert.equal(decide({ ...docs, PR_MERGE_SHA: "" }), full, "missing merge ref");
		for (const event of ["workflow_dispatch", "push", "merge_group"]) assert.equal(decide(docs, event), full, event);
		for (const file of ["src/lesson.ts", "src/agent/prompts/prompt.md", ".github/workflows/ci.yml",
			"package-lock.json", "runtime/dsh/package-lock.json", "docs/new-image.svg", "docs/unexpected name.md"]) {
			assert.equal(decide(mergeFixture(() => {
				put("docs/guide.md", "updated guide");
				put(file, "mixed change");
			})), full, file);
		}
		assert.equal(decide(mergeFixture(() => rmSync(path.join(checkout, "docs/guide.md")))), full, "deletion");
		assert.equal(decide(mergeFixture(() => renameSync(path.join(checkout, "src/lesson.ts"), path.join(checkout, "docs/moved.md")))), full, "rename from code");
		assert.equal(decide(mergeFixture(() => {}, () => {
			git("update-index", "--add", "--cacheinfo", "120000," + git("hash-object", "-w", "docs/guide.md") + ",docs/linked.md");
		})), full, "an added symlink is not a prose file");
		assert.equal(decide(mergeFixture(() => {})), full, "empty diff");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("CI retains required names and full gates; only successful prose classification skips heavy steps", () => {
	const root = path.resolve(import.meta.dirname, "..");
	const workflow = yaml.load(readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8"));
	assert.deepEqual(workflow.on, {
		push: { branches: ["main"] }, pull_request: null, merge_group: { types: ["checks_requested"] }, workflow_dispatch: null,
	});
	assert.deepEqual(workflow.permissions, { contents: "read" });
	assert.equal(workflow.jobs.scope?.if, "github.event_name == 'pull_request'");
	assert.equal(workflow.jobs.scope?.steps?.[0]?.with?.["fetch-depth"], 2);
	const names = {
		dsh: "DSH host and session recovery",
		tests: "Application tests (${{ matrix.shard }}/3)",
		quality: "Typecheck, skills and lint",
		standalone: "Standalone (${{ matrix.platform }})",
	};
	for (const [id, name] of Object.entries(names)) {
		const job = workflow.jobs[id]!;
		assert.equal(job.name, name, id);
		assert.equal(job.needs, "scope", id);
		assert.equal(job.if, "${{ !cancelled() }}", id + ": do not require a successful or present scope job");
		assert.equal(job.env?.CI_SCOPE,
			"${{ needs.scope.result == 'success' && needs.scope.outputs.docs_only == 'true' && 'docs' || 'full' }}", id);
		if (id !== "quality") {
			assert.equal(job.steps?.[0]?.if, "env.CI_SCOPE == 'docs'");
			for (const step of job.steps?.slice(1) ?? []) assert.match(step.if ?? "", /^env\.CI_SCOPE != 'docs'(?:$| && )/, id);
		}
	}
	assert.deepEqual(workflow.jobs.tests?.strategy, { "fail-fast": false, matrix: { shard: [1, 2, 3] } });
	assert.deepEqual(workflow.jobs.standalone?.strategy, {
		"fail-fast": false,
		matrix: { include: [
			{ os: "macos-15", platform: "mac-arm64" },
			{ os: "windows-2025", platform: "windows-x64" },
			{ os: "ubuntu-24.04", platform: "linux-x64" },
		] },
	});
	assert.equal(workflow.jobs.standalone?.["runs-on"],
		"${{ needs.scope.result == 'success' && needs.scope.outputs.docs_only == 'true' && 'ubuntu-24.04' || matrix.os }}");
	const docSteps = workflow.jobs.quality?.steps?.filter(step => step.if === "env.CI_SCOPE == 'docs'")?.map(step => step.run);
	assert.deepEqual(docSteps, [
		"npm ci --ignore-scripts",
		"node --import tsx --test --test-concurrency=1 tests/plugin-api-reference.test.ts tests/plugin-authoring-bundle.test.ts tests/plugin-setup.test.ts",
	]);
	const standalone = workflow.jobs.standalone?.steps ?? [];
	const trace = standalone.findIndex(step => step.run === "node scripts/smoke-provider-runtime.mjs");
	const staging = standalone.findIndex(step => step.run?.includes("npm run desktop:dsh"));
	const bundled = standalone.findIndex(step => step.run?.includes("tests/dsh/standalone.smoke.ts"));
	assert.ok(trace >= 0 && trace < staging && staging < bundled, "fresh trace before staging, complete payload before smoke");
	assert.equal(standalone[staging]?.run?.includes("node scripts/smoke-plan-labels.mjs &"), true);
	assert.equal(standalone.find(step => step.run?.includes("tests/dsh/window.smoke.ts"))?.if,
		"env.CI_SCOPE != 'docs' && matrix.platform == 'windows-x64'");
	for (const job of Object.values(workflow.jobs)) {
		for (const step of job.steps ?? []) {
			if (step.uses === "actions/checkout@v7") assert.equal(step.with?.["persist-credentials"], false);
		}
	}
});
