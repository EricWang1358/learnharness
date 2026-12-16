import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
	productDshModelSelection, productDshModelStatus, parseProductDshModelStatus, parseProductDshAction, parseProductDshChoices,
} from "../../src/core/dsh-product-model.ts";
import { privateDshBetaApiAllowed } from "../../src/server/private-dsh-beta-routes.ts";

const { privateBetaClassroomApiAllowed } = createRequire(import.meta.url)("../../electron/windows-private-beta.cjs");
const origin = "http://127.0.0.1:48125";
const known = { provider: "custom", model: "acme/tutor-2:tip", effort: "high" };

test("only an exact product picker POST can ask the owner for a local model edit", async () => {
	const { POST } = await import("../../app/api/dsh-model/selection/route.ts");
	const path = origin + "/api/dsh-model/selection";
	const valid = new Request(path, { method: "POST", body: '{"action":"list"}', headers: { "content-type": "application/json" } });
	assert.equal((await POST(valid)).status, 403);
	for (const product of [true, false]) {
		for (const method of ["POST", "GET", "PUT", "HEAD"]) for (const suffix of ["", "?", "/", "#hash", "?credentials=1"]) {
			const request = { method, url: path + suffix };
			const permitted = product && method === "POST" && suffix === "";
			assert.equal(privateDshBetaApiAllowed(request, product), permitted);
			assert.equal(privateBetaClassroomApiAllowed(origin, request, product), permitted);
		}
	}
	assert.deepEqual(parseProductDshAction({ action: "list" }), { action: "list" });
	const select = { action: "select", selection: known };
	assert.deepEqual(parseProductDshAction(select), select);
	assert.deepEqual(parseProductDshChoices([known, known]), [known]);
	for (const invalid of [{ action: "list", path: "bad" }, { action: "select" }, null, { ...select, token: "no" },
		{ ...select, selection: { ...known, extra: "no" } }, { ...select, action: "delete" }]) {
		assert.equal(parseProductDshAction(invalid), undefined);
	}
	assert.equal(parseProductDshChoices(Array(257).fill(known)), undefined);
	assert.equal(parseProductDshChoices([known, { ...known, token: "no" }]), undefined);
});

test("only the distinctly owned product may fetch the exact read-only model projection", async () => {
	const { GET } = await import("../../app/api/dsh-model/route.ts");
	const good = new Request(origin + "/api/dsh-model");
	assert.equal(privateDshBetaApiAllowed(good), false);
	assert.equal(privateBetaClassroomApiAllowed(origin, good), false);
	assert.equal(privateDshBetaApiAllowed(good, true), true);
	assert.equal(privateBetaClassroomApiAllowed(origin, good, true), true);
	assert.equal((await GET(good)).status, 403, "shape alone never confers authority");
	for (const [tail, method] of [
		["/api/dsh-model", "POST"], ["/api/dsh-model", "HEAD"], ["/api/dsh-model?inline=1", "GET"],
		["/api/dsh-model?", "GET"], ["/api/dsh-model/", "GET"], ["/api/dsh-model#settings", "GET"],
		["/api/dsh%2dmodel", "GET"], ["/api/settings", "GET"], ["/api/models", "GET"],
		["/api/dsh-model/credentials", "GET"],
	] as const) {
		const req = { url: origin + tail, method };
		assert.equal(privateDshBetaApiAllowed(req, true), false, tail + " " + method);
		assert.equal(privateBetaClassroomApiAllowed(origin, req, true), false, tail + " " + method);
	}
});

test("a supported saved selection round trips; unsupported or extra fields do not become a pin", () => {
	assert.deepEqual(productDshModelStatus(undefined), { status: "not-configured" });
	assert.deepEqual(parseProductDshModelStatus({status: "not-configured"}), { status: "not-configured" });
	assert.deepEqual(productDshModelStatus(known), { status: "configured", selection: known });
	assert.deepEqual(parseProductDshModelStatus(productDshModelStatus(known)), { status: "configured", selection: known });
	for (const value of [
		{ ...known, model: "https://example.invalid/path" }, { ...known, model: "../folder" },
		{ ...known, model: "x\\y" }, { ...known, model: "x".repeat(257) }, { ...known, effort: "unsupported" },
		{ ...known, effort: undefined }, { ...known, provider: " custom" }, { ...known, extra: "ignore-me" },
	]) {
		assert.equal(productDshModelSelection(value), undefined);
		assert.deepEqual(productDshModelStatus(value), { status: "not-configured" });
		assert.equal(parseProductDshModelStatus({ status: "configured", selection: value }), undefined);
	}
});
