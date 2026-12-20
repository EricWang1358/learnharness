/** Several DSH pages edit the same section. A queued form has the fields
 * it displayed at click time, while the previous save may have since
 * updated other fields. Replay just that form's changes over the ACK.
 * Models, permissions, etc. are atomic values, never recursively mixed. */
export function replaySettingsEdit(
	seen: object | undefined,
	edit: object,
	latest: object | undefined,
	explicitField?: string,
) {
	if (seen === latest) return edit;
	return overlay(seen, edit, latest, explicitField, true);
}

function overlay(seen: object | undefined, edit: object, latest: object | undefined,
	explicitField: string | undefined, topLevel: boolean): object {
	const before = new Map<string, unknown>(Object.entries(seen ?? {}));
	const result = new Map<string, unknown>(Object.entries(latest ?? {}));
	for (const key of before.keys()) if (!Object.hasOwn(edit, key)) result.delete(key);
	for (const [key, next] of Object.entries(edit)) {
		const old = before.get(key);
		// A number may be typed back to its original value before the
		// previous number was acknowledged. Honor that deliberate edit.
		if (key !== explicitField && before.has(key) && Object.is(old, next)) continue;
		if (next === undefined) { result.delete(key); continue; }
		if (topLevel && (key === "classroom" || key === "teaching" || key === "expandByDefault")) {
			result.set(key, overlay(old as object | undefined, next, result.get(key) as object | undefined, undefined, false));
		} else result.set(key, next);
	}
	return Object.fromEntries(result);
}
