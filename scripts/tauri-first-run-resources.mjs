/**
 * Build-only, source-preserving manifest for the native first-run ESM graph.
 * Enumerated from a read-only import of the fixed adapter with the matching
 * Node and lock. No tracing, discovery, loader or external tooling runs here.
 * On an intentional source/dependency change, re-audit the exact loaded
 * inventory and refresh the path+content seals; never widen it by glob.
 * Build from the audited bytes (no checkout newline conversion). These
 * seals check the approved input snapshot, not an installer signature.
 */
import { createHash } from "node:crypto";

const groups = {
	app: {
		".": "LICENSE",
		"src/core": "argument-heal.ts citations.ts compaction.ts context-usage.ts immutable-data.ts native-messages.ts pending.ts plugin-problems.ts plugin-questions.ts plugin-submissions.ts plugin-validation.ts practice-problems.ts question-core.ts random-id.ts tool-parts.ts value-debris.ts",
		"src/core/contracts": "antigravity.ts chat.ts claude-code.ts plan.ts probe.ts",
		"src/server": "legacy-first-run-control.ts legacy-first-run-flow.ts legacy-first-run-import.ts",
	},
	zod: {
		".": "LICENSE index.js",
		"v4/classic": "checks.js coerce.js compat.js deep-partial.js errors.js external.js from-json-schema.js in-out.js iso.js parse.js schemas.js",
		"v4/core": "api.js checks.js compile.js core.js doc.js errors.js index.js json-schema-generator.js json-schema-processors.js json-schema.js memoizer.js parse.js regexes.js registries.js schemas.js to-json-schema.js util.js versions.js visit.js",
		"v4/locales": "ar.js az.js be.js bg.js bn.js ca.js ckb.js cs.js da.js de.js el.js en.js eo.js es.js fa.js fi.js fr-CA.js fr.js gu.js he.js hi.js hr.js hu.js hy.js id.js index.js is.js it.js ja.js ka.js kh.js km.js kn.js ko.js lt.js mk.js ms.js ne.js nl.js nn.js no.js ota.js pl.js ps.js pt-BR.js pt.js ro.js ru.js sk.js sl.js sv.js ta.js tg.js th.js tk.js tr.js ua.js uk.js ur.js uz.js vi.js yo.js zh-CN.js zh-TW.js",
	},
	typebox: {
		"build/compile": "code.mjs compile.mjs index.mjs validator.mjs",
		"build/format": "_registry.mjs date.mjs date_time.mjs duration.mjs email.mjs format.mjs hostname.mjs idn_email.mjs idn_hostname.mjs index.mjs ipv4.mjs ipv6.mjs iri.mjs iri_reference.mjs json_pointer.mjs json_pointer_uri_fragment.mjs regex.mjs relative_json_pointer.mjs time.mjs uri.mjs uri_reference.mjs uri_template.mjs url.mjs uuid.mjs",
		"build/format/idna/format": "bidi.mjs puny.mjs",
		"build/format/idna": "hostname.mjs idn-hostname.mjs index.mjs",
		"build/format/idna/label": "ascii.mjs puny.mjs unicode.mjs",
		"build/format/idna/pattern": "pattern.mjs",
		"build/guard": "emit.mjs globals.mjs guard.mjs index.mjs native.mjs string.mjs",
		"build": "index.mjs typebox.mjs",
		"build/schema": "build.mjs check.mjs compile.mjs errors.mjs index.mjs parse.mjs schema.mjs",
		"build/schema/engine": "_context.mjs _exact_optional.mjs _externals.mjs _functions.mjs _reducer.mjs _refine.mjs _regexp.mjs _stack.mjs _unique.mjs additionalItems.mjs additionalProperties.mjs allOf.mjs anyOf.mjs boolean.mjs const.mjs contains.mjs dependencies.mjs dependentRequired.mjs dependentSchemas.mjs dynamicRef.mjs enum.mjs exclusiveMaximum.mjs exclusiveMinimum.mjs format.mjs if.mjs index.mjs items.mjs maxContains.mjs maxItems.mjs maxLength.mjs maxProperties.mjs maximum.mjs minContains.mjs minItems.mjs minLength.mjs minProperties.mjs minimum.mjs multipleOf.mjs not.mjs oneOf.mjs pattern.mjs patternProperties.mjs prefixItems.mjs properties.mjs propertyNames.mjs recursiveRef.mjs ref.mjs required.mjs schema.mjs type.mjs unevaluatedItems.mjs unevaluatedProperties.mjs uniqueItems.mjs",
		"build/schema/intern": "index.mjs intern.mjs",
		"build/schema/pointer": "index.mjs pointer.mjs pointer_get.mjs",
		"build/schema/resolve": "index.mjs resolve.mjs",
		"build/schema/static": "index.mjs",
		"build/schema/types": "_refine.mjs additionalItems.mjs additionalProperties.mjs allOf.mjs anchor.mjs anyOf.mjs const.mjs contains.mjs default.mjs defs.mjs dependencies.mjs dependentRequired.mjs dependentSchemas.mjs dynamicAnchor.mjs dynamicRef.mjs else.mjs enum.mjs exclusiveMaximum.mjs exclusiveMinimum.mjs format.mjs id.mjs if.mjs index.mjs items.mjs maxContains.mjs maxItems.mjs maxLength.mjs maxProperties.mjs maximum.mjs minContains.mjs minItems.mjs minLength.mjs minProperties.mjs minimum.mjs multipleOf.mjs not.mjs oneOf.mjs pattern.mjs patternProperties.mjs prefixItems.mjs properties.mjs propertyNames.mjs recursiveAnchor.mjs recursiveRef.mjs ref.mjs required.mjs schema.mjs then.mjs type.mjs unevaluatedItems.mjs unevaluatedProperties.mjs uniqueItems.mjs",
		"build/system/arguments": "arguments.mjs index.mjs",
		"build/system/environment": "environment.mjs evaluate.mjs index.mjs",
		"build/system/hashing": "hash.mjs index.mjs",
		"build/system": "index.mjs system.mjs",
		"build/system/locale": "_config.mjs _locale.mjs ar_001.mjs bn_BD.mjs cs_CZ.mjs de_DE.mjs el_GR.mjs en_US.mjs es_419.mjs es_AR.mjs es_ES.mjs es_MX.mjs fa_IR.mjs fil_PH.mjs fr_CA.mjs fr_FR.mjs ha_NG.mjs hi_IN.mjs hu_HU.mjs id_ID.mjs index.mjs it_IT.mjs ja_JP.mjs ko_KR.mjs ms_MY.mjs nl_NL.mjs pl_PL.mjs pt_BR.mjs pt_PT.mjs ro_RO.mjs ru_RU.mjs sv_SE.mjs sw_TZ.mjs th_TH.mjs tr_TR.mjs uk_UA.mjs ur_PK.mjs vi_VN.mjs yo_NG.mjs zh_Hans.mjs zh_Hant.mjs",
		"build/system/memory": "assign.mjs clone.mjs create.mjs discard.mjs freeze.mjs index.mjs memory.mjs metrics.mjs update.mjs",
		"build/system/settings": "index.mjs settings.mjs",
		"build/system/unreachable": "index.mjs unreachable.mjs",
		"build/type/action": "_add_immutable.mjs _add_optional.mjs _add_readonly.mjs _remove_immutable.mjs _remove_optional.mjs _remove_readonly.mjs capitalize.mjs conditional.mjs constructor_parameters.mjs evaluate.mjs exclude.mjs extract.mjs index.mjs indexed.mjs instance_type.mjs interface.mjs keyof.mjs lowercase.mjs mapped.mjs module.mjs non_nullable.mjs omit.mjs parameters.mjs partial.mjs pick.mjs readonly_object.mjs required.mjs return_type.mjs uncapitalize.mjs uppercase.mjs with.mjs",
		"build/type/engine/call": "distribute_arguments.mjs instantiate.mjs resolve_arguments.mjs resolve_target.mjs",
		"build/type/engine/conditional": "index.mjs instantiate.mjs",
		"build/type/engine/constructor_parameters": "index.mjs instantiate.mjs",
		"build/type/engine/cyclic": "candidates.mjs check.mjs dependencies.mjs extends.mjs index.mjs instantiate.mjs target.mjs",
		"build/type/engine/enum": "index.mjs typescript_enum_to_enum_values.mjs",
		"build/type/engine/evaluate": "broaden.mjs compare.mjs composite.mjs distribute.mjs evaluate.mjs flatten.mjs index.mjs instantiate.mjs narrow.mjs",
		"build/type/engine/exclude": "index.mjs instantiate.mjs operation.mjs",
		"build/type/engine/extract": "index.mjs instantiate.mjs operation.mjs",
		"build/type/engine/helpers": "index.mjs keys.mjs keys_to_indexer.mjs union.mjs",
		"build/type/engine/immutable": "instantiate_add.mjs instantiate_remove.mjs",
		"build/type/engine": "index.mjs instantiate.mjs",
		"build/type/engine/indexable": "from_cyclic.mjs from_dependent.mjs from_enum.mjs from_intersect.mjs from_literal.mjs from_template_literal.mjs from_type.mjs from_union.mjs to_indexable.mjs to_indexable_keys.mjs",
		"build/type/engine/indexed": "array_indexer.mjs from_array.mjs from_object.mjs from_tuple.mjs from_type.mjs index.mjs instantiate.mjs",
		"build/type/engine/instance_type": "index.mjs instantiate.mjs",
		"build/type/engine/interface": "index.mjs instantiate.mjs",
		"build/type/engine/intrinsics": "from_literal.mjs from_template_literal.mjs from_type.mjs from_union.mjs index.mjs instantiate.mjs mapping.mjs",
		"build/type/engine/keyof": "from_any.mjs from_array.mjs from_object.mjs from_record.mjs from_tuple.mjs from_type.mjs index.mjs instantiate.mjs",
		"build/type/engine/mapped": "index.mjs instantiate.mjs mapped_operation.mjs mapped_variants.mjs",
		"build/type/engine/module": "index.mjs instantiate.mjs",
		"build/type/engine/non_nullable": "index.mjs instantiate.mjs",
		"build/type/engine/object": "collapse.mjs from_cyclic.mjs from_dependent.mjs from_intersect.mjs from_object.mjs from_tuple.mjs from_type.mjs from_union.mjs index.mjs",
		"build/type/engine/omit": "from_type.mjs index.mjs instantiate.mjs",
		"build/type/engine/optional": "instantiate_add.mjs instantiate_remove.mjs",
		"build/type/engine/parameters": "index.mjs instantiate.mjs",
		"build/type/engine/partial": "from_cyclic.mjs from_dependent.mjs from_intersect.mjs from_object.mjs from_type.mjs from_union.mjs index.mjs instantiate.mjs",
		"build/type/engine/patterns": "index.mjs pattern.mjs template.mjs",
		"build/type/engine/pick": "from_type.mjs index.mjs instantiate.mjs",
		"build/type/engine/priority": "index.mjs priority.mjs",
		"build/type/engine/readonly": "instantiate_add.mjs instantiate_remove.mjs",
		"build/type/engine/readonly_object": "from_array.mjs from_cyclic.mjs from_dependent.mjs from_intersect.mjs from_object.mjs from_tuple.mjs from_type.mjs from_union.mjs index.mjs instantiate.mjs",
		"build/type/engine/record": "from_key.mjs from_key_any.mjs from_key_boolean.mjs from_key_enum.mjs from_key_integer.mjs from_key_intersect.mjs from_key_literal.mjs from_key_number.mjs from_key_string.mjs from_key_template_literal.mjs from_key_union.mjs index.mjs instantiate.mjs record_create.mjs",
		"build/type/engine/ref": "index.mjs instantiate.mjs",
		"build/type/engine/required": "from_cyclic.mjs from_dependent.mjs from_intersect.mjs from_object.mjs from_type.mjs from_union.mjs index.mjs instantiate.mjs",
		"build/type/engine/rest": "index.mjs spread.mjs",
		"build/type/engine/return_type": "index.mjs instantiate.mjs",
		"build/type/engine/template_literal": "create.mjs decode.mjs encode.mjs index.mjs instantiate.mjs is_finite.mjs is_pattern.mjs static.mjs",
		"build/type/engine/this": "expand_this.mjs",
		"build/type/engine/tuple": "to_object.mjs",
		"build/type/engine/with": "index.mjs instantiate.mjs",
		"build/type/extends": "any.mjs array.mjs bigint.mjs boolean.mjs constructor.mjs dependent.mjs enum.mjs extends.mjs extends_left.mjs extends_right.mjs function.mjs index.mjs inference.mjs integer.mjs intersect.mjs literal.mjs never.mjs null.mjs number.mjs object.mjs parameters.mjs record.mjs result.mjs return_type.mjs string.mjs symbol.mjs template_literal.mjs tuple.mjs undefined.mjs union.mjs unknown.mjs void.mjs",
		"build/type": "index.mjs",
		"build/type/script": "index.mjs mapping.mjs parser.mjs script.mjs",
		"build/type/script/token": "bigint.mjs const.mjs ident.mjs index.mjs integer.mjs number.mjs rest.mjs span.mjs string.mjs unsigned_integer.mjs unsigned_number.mjs until.mjs until_1.mjs",
		"build/type/script/token/internal": "char.mjs guard.mjs many.mjs match.mjs optional.mjs take.mjs trim.mjs",
		"build/type/types": "_codec.mjs _immutable.mjs _optional.mjs _readonly.mjs _refine.mjs any.mjs array.mjs bigint.mjs boolean.mjs call.mjs constructor.mjs cyclic.mjs deferred.mjs dependent.mjs enum.mjs function.mjs generic.mjs identifier.mjs index.mjs infer.mjs integer.mjs intersect.mjs literal.mjs never.mjs null.mjs number.mjs object.mjs parameter.mjs properties.mjs record.mjs ref.mjs rest.mjs schema.mjs static.mjs string.mjs symbol.mjs template_literal.mjs this.mjs tuple.mjs undefined.mjs union.mjs unknown.mjs unsafe.mjs void.mjs",
		"build/value/assert": "assert.mjs index.mjs",
		"build/value/check": "check.mjs index.mjs",
		"build/value/clean": "additional.mjs clean.mjs from_array.mjs from_cyclic.mjs from_intersect.mjs from_object.mjs from_record.mjs from_ref.mjs from_tuple.mjs from_type.mjs from_union.mjs index.mjs",
		"build/value/clone": "clone.mjs index.mjs",
		"build/value/codec": "callback.mjs decode.mjs encode.mjs from_array.mjs from_cyclic.mjs from_intersect.mjs from_object.mjs from_record.mjs from_ref.mjs from_tuple.mjs from_type.mjs from_union.mjs has.mjs index.mjs",
		"build/value/convert": "convert.mjs from_additional.mjs from_array.mjs from_bigint.mjs from_boolean.mjs from_cyclic.mjs from_enum.mjs from_integer.mjs from_intersect.mjs from_literal.mjs from_null.mjs from_number.mjs from_object.mjs from_record.mjs from_ref.mjs from_string.mjs from_template_literal.mjs from_tuple.mjs from_type.mjs from_undefined.mjs from_union.mjs from_void.mjs index.mjs",
		"build/value/convert/try": "index.mjs try.mjs try_array.mjs try_bigint.mjs try_boolean.mjs try_null.mjs try_number.mjs try_result.mjs try_string.mjs try_undefined.mjs",
		"build/value/create": "create.mjs error.mjs from_array.mjs from_bigint.mjs from_boolean.mjs from_constructor.mjs from_cyclic.mjs from_default.mjs from_enum.mjs from_function.mjs from_integer.mjs from_intersect.mjs from_literal.mjs from_never.mjs from_null.mjs from_number.mjs from_object.mjs from_record.mjs from_ref.mjs from_string.mjs from_symbol.mjs from_template_literal.mjs from_tuple.mjs from_type.mjs from_undefined.mjs from_union.mjs from_void.mjs index.mjs",
		"build/value/default": "default.mjs from_array.mjs from_cyclic.mjs from_default.mjs from_intersect.mjs from_object.mjs from_record.mjs from_ref.mjs from_tuple.mjs from_type.mjs from_union.mjs index.mjs",
		"build/value/delta": "diff.mjs edit.mjs index.mjs patch.mjs",
		"build/value/equal": "equal.mjs index.mjs",
		"build/value/errors": "errors.mjs index.mjs",
		"build/value/hash": "hash.mjs index.mjs",
		"build/value": "index.mjs value.mjs",
		"build/value/parse": "index.mjs parse.mjs",
		"build/value/pipeline": "index.mjs pipeline.mjs",
		"build/value/pointer": "index.mjs",
		"build/value/repair": "error.mjs from_array.mjs from_enum.mjs from_intersect.mjs from_object.mjs from_record.mjs from_ref.mjs from_template_literal.mjs from_tuple.mjs from_type.mjs from_union.mjs from_unknown.mjs index.mjs repair.mjs",
		"build/value/shared": "index.mjs optional_undefined.mjs union_priority_sort.mjs union_score_select.mjs",
		".": "license",
	},
};

const FIXED_EXPORTS = {
	zod: { ".": "./index.js" },
	typebox: {
		".": "./build/index.mjs",
		"./format": "./build/format/index.mjs",
		"./system": "./build/system/index.mjs",
		"./compile": "./build/compile/index.mjs",
		"./value": "./build/value/index.mjs",
	},
};

const PINS = {
	"zod": {
		"version": "4.6.7",
		"integrity": "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
		"license": "MIT"
	},
	"typebox": {
		"version": "1.3.27",
		"integrity": "sha512-zu+jc1pcy4UiNThxikUr36f0Rybk9PEeCg/NE6adeWr/SKsdNO4EzZHYRDlv2YCVAfj3Odq3dESSo/jNyoBXzA==",
		"license": "MIT"
	}
};

const SNAPSHOTS = {
	"app": {
		"bytes": 347698,
		"digest": "ac15dfdc6b31584ce32fc98b0032d786624b716e3015dcbe6662baeed18f2000"
	},
	"zod": {
		"bytes": 855539,
		"digest": "a19bb3767c76f2428f78de09efc915b98c4362c4edc36586c07845c757fd41a8"
	},
	"typebox": {
		"bytes": 864592,
		"digest": "4864e362254f5599df3c40f2fb10b9065cbe2b9dbec46ce11314aea63113b5d2"
	}
};

const runtimeFiles = group => Object.entries(groups[group]).flatMap(([directory, names]) =>
	names.split(" ").map(name => directory === "." ? name : directory + "/" + name)
).sort();
const vendor = Object.keys(PINS);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => Buffer.from(JSON.stringify(value, null, "\t") + "\n");
const entry = "control.mjs";
const worker = "owned-worker.mjs";
const workerSource = "scripts/tauri-first-run-owned-worker.mjs";
const workerSeal = "e5b16dc0e79805f098f5fffd40ddbb1fbac53545831d5ae3a4ac627e01578152";

export const FIRST_RUN_SOURCE_PATHS = Object.freeze([
	"package-lock.json",
	workerSource,
	...runtimeFiles("app"),
	...vendor.flatMap(name => ["package.json", ...runtimeFiles(name)].map(path => "node_modules/" + name + "/" + path)),
]);

export class FirstRunClosureError extends Error {}
const fail = reason => { throw new FirstRunClosureError(reason); };

function metadata(bytes) {
	try { return JSON.parse(bytes.toString("utf8")); }
	catch { return fail("Invalid first-run dependency metadata"); }
}

export function collectFirstRun(read) {
	const packageLock = read("package-lock.json");
	const rootPackages = metadata(packageLock)?.packages;
	if (!rootPackages) fail("Missing first-run dependency locks");

	const workerBytes = read(workerSource);
	if (sha256(workerBytes) !== workerSeal) fail("The owned first-run worker differs from the reviewed source");

	const files = new Map([[worker, workerBytes]]);
	for (const name of vendor) {
		const installed = metadata(read("node_modules/" + name + "/package.json"));
		const locked = rootPackages["node_modules/" + name];
		const pin = PINS[name];
		if (installed?.name !== name || installed?.version !== pin.version || installed?.license !== pin.license ||
			locked?.version !== pin.version || locked?.integrity !== pin.integrity || locked?.license !== pin.license) {
			fail("First-run runtime dependencies do not match their reviewed locks");
		}
		for (const [specifier, target] of Object.entries(FIXED_EXPORTS[name])) {
			const expected = installed.exports?.[specifier];
			if (expected?.import !== target) fail("Unexpected first-run dependency export path");
		}
		// Do not redistribute package scripts, unrelated subpath exports
		// or package-local installation settings.
		files.set("node_modules/" + name + "/package.json", json({
			name, version: pin.version, license: pin.license, type: "module", private: true,
			exports: FIXED_EXPORTS[name],
		}));
	}
	for (const group of ["app", ...vendor]) {
		const prefix = group === "app" ? "" : "node_modules/" + group + "/";
		const seal = createHash("sha256");
		let total = 0;
		for (const path of runtimeFiles(group)) {
			const bytes = read(prefix + path);
			total += bytes.length;
			// Also bounds memory if a local build input is oversized.
			if (total > SNAPSHOTS[group].bytes) fail("First-run source snapshot differs from the reviewed closure");
			seal.update(path + "\0" + sha256(bytes) + "\n");
			files.set(prefix + path, bytes);
		}
		if (total !== SNAPSHOTS[group].bytes || seal.digest("hex") !== SNAPSHOTS[group].digest) {
			fail("First-run source snapshot differs from the reviewed closure");
		}
	}

	files.set("package.json", json({ type: "module", private: true, license: "AGPL-3.0-only", exports: "./" + entry }));
	files.set(entry, Buffer.from(
		'// Private native-owner module; importing this file does not run an operation.\n' +
		'export { servePrivateFirstRunControl } from "./src/server/legacy-first-run-control.ts";\n',
	));
	files.set("first-run.lock.json", json({
		version: 1,
		entry,
		worker,
		sourceLockSha256: sha256(packageLock),
		dependencies: PINS,
		files: Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
			.map(([path, bytes]) => [path, sha256(bytes)])),
	}));
	return files;
}
