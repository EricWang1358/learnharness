import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

type WorkflowStep = { run?: string; if?: string };
type Workflow = { jobs: Record<string, { steps?: WorkflowStep[] }> };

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
	assert.match(readFileSync(path.join(root, "docs", "development.md"), "utf8"), /npm run plugins:setup/);
});
