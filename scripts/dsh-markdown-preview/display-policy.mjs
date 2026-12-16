import assert from "node:assert/strict";

export function adaptPinnedRenderer(ts, source, file) {
	const ast = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
	const replacements = {
		renderAnchor: "{ return <Fragment key={key}>{children}</Fragment> }",
		renderImage: "{ return <span key={key} className={css.imageAlt}>{alt}</span> }",
	};
	const retired = new Set(["renderSafeLink", "MarkdownAnchor", "MarkdownFileLink", "MarkdownImage", "LoadedMarkdownImage"]);
	const removedImports = new Set(["../LinkIcon.tsx", "../HoverCard.tsx", "../DraggableImage.tsx", "../ImageLightbox.tsx", "../ImagePreview.tsx"]);
	const edits = [];
	for (const statement of ast.statements) {
		if (ts.isImportDeclaration(statement) && removedImports.delete(statement.moduleSpecifier.text)) {
			edits.push([statement.getStart(ast), statement.end, ""]);
		}
		if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body) continue;
		const name = statement.name.text;
		if (retired.delete(name)) edits.push([statement.getStart(ast), statement.end, ""]);
		if (Object.hasOwn(replacements, name)) edits.push([statement.body.getStart(ast), statement.body.end, replacements[name]]);
		if (name === "renderNode") {
			const found = [];
			const inspect = node => {
				if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression) && node.expression.text === "inlineCode") found.push(node);
				ts.forEachChild(node, inspect);
			};
			inspect(statement.body);
			assert.equal(found.length, 1);
			// Preserve the exact upstream inline-code whitespace normalization and
			// terminal literal element, but omit virtual file/link callback branches.
			const statements = found[0].statements[0].statements;
			const normalize = statements[0].getText(ast);
			const literal = statements.at(-1).getText(ast);
			assert.ok(normalize.startsWith("const value = node.value.replace(") && literal === "return <code key={key}>{value}</code>");
			edits.push([found[0].getStart(ast), found[0].end, "case 'inlineCode': { " + normalize + "; " + literal + " }"]);
		}
	}
	assert.equal(retired.size, 0);
	assert.equal(removedImports.size, 0);
	assert.equal(edits.length, 13);
	return edits.sort((a, b) => b[0] - a[0]).reduce((copy, [from, to, value]) => copy.slice(0, from) + value + copy.slice(to), source);
}

export function adaptPinnedCodeBlock(source) {
	// Keep official code rendering, highlighting and labels, but give its
	// toolbar no clipboard/interactive callbacks in this isolated pane.
	const onCopy = / onCopy=\{onCopy\}/gu;
	assert.equal(Array.from(source.matchAll(onCopy)).length, 2);
	assert.ok(source.includes("onWrap={wrapToggle}"));
	return source.replace(onCopy, "").replace("onWrap={wrapToggle}", "");
}
