/** A bound route ID can appear in copyable diagnostics. Exclude URLs,
 * local paths, arbitrary provider prose and likely keys even if entered as a model ID. */
export function diagnosticDisplayId(id: unknown) {
	return typeof id === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_.:/-]{0,127}$/u.test(id) &&
		!/(?:^[a-z]:\/|\/\/|\.\.|(?:^|[/:])(?:sk-|rk-|ghp_|github_pat_|eyJ|Bearer)|[A-Fa-f0-9]{32})/i.test(id) ? id : undefined;
}
