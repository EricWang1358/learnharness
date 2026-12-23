import type { Element, Root } from "hast";
import { createContext, useContext, type ReactNode } from "react";
import type { ExtraProps } from "streamdown";
import { isPrivateWorkspacePart, isWorkspacePart } from "@/src/core";
import { mdComponents } from "./md-blocks";

export type FileTarget = { path: string; heading?: string };
export type CourseFiles = { root: string; open: (target: FileTarget) => void };
export const FileLinks = createContext<CourseFiles | undefined>(undefined);

// This is a UI filter, not authorization. Files still reads through the
// course-bound workspace API (publicPath + resolveMember, including symlinks).
export function fileTarget(href: string, root: string): FileTarget | undefined {
	const hash = href.indexOf("#");
	let path: string, heading: string;
	try {
		path = decodeURIComponent(hash < 0 ? href : href.slice(0, hash)).replaceAll("\\", "/");
		heading = hash < 0 ? "" : decodeURIComponent(href.slice(hash + 1));
	} catch { return; }
	if (/%[\da-f]{2}|[\p{Cc}]/iu.test(path) || /\p{Cc}/u.test(heading)) return;
	if (/^file:/iu.test(path)) {
		if (!/^file:\/(?:\/(?:localhost)?\/)?[^/]/iu.test(path)) return;
		path = path.replace(/^file:(?:\/\/(?:localhost)?)?\//iu, "/");
		if (/^\/[a-z]:\//iu.test(path)) path = path.slice(1);
	}
	if (/^(?:[a-z]:)?\//iu.test(path)) {
		const base = root.replaceAll("\\", "/").replace(/\/$/u, "") + "/";
		const prefix = path.slice(0, base.length);
		if (path.startsWith("//") || (/^[a-z]:\//iu.test(base) ? prefix.toLowerCase() !== base.toLowerCase() : prefix !== base)) return;
		path = path.slice(base.length);
	}
	path = path.replace(/^\.\//u, "");
	if (path.length >= 1400 || path.split("/").some(part => !isWorkspacePart(part) || isPrivateWorkspacePart(part))) return;
	return heading ? { path, heading } : { path };
}

function anchors(tree: Root | Element, visit: (node: Element) => void) {
	for (const child of tree.children) if (child.type === "element") {
		if (child.tagName === "a") visit(child);
		anchors(child, visit);
	}
}

// Record only Markdown anchors BEFORE raw HTML becomes elements. Offsets are
// parser-owned, scoped to one VFile; no HTML attribute can mint an action.
const destinations = new WeakMap<object, Map<number, string>>();
export function rememberFileLinks() {
	return (tree: Root, file: object) => {
		const links = new Map<number, string>();
		anchors(tree, node => {
			const href = node.properties.href, offset = node.position?.start.offset;
			if (offset !== undefined && typeof href === "string") links.set(offset, href);
		});
		destinations.set(file, links);
	};
}

// After sanitize: keep ordinary links on Streamdown's own safety path. Local
// hrefs must never navigate the browser, even on surfaces without a course.
export function routeFileLinks() {
	return (tree: Root, file: object) => {
		const links = destinations.get(file);
		anchors(tree, node => {
			const href = node.properties.href;
			if (typeof href === "string" && /^(?:#|[a-z][\w+.-]*:)/iu.test(href)) return;
			const source = links?.get(node.position?.start.offset ?? -1);
			if (source) {
				node.tagName = "course-file";
				node.properties = { source };
			} else delete node.properties.href;
		});
	};
}

function CourseFile({ children, node }: ExtraProps & { children?: ReactNode }) {
	const files = useContext(FileLinks);
	const source = node?.properties.source;
	const target = files && typeof source === "string" && fileTarget(source, files.root);
	if (!files || !target) return <>{children}</>;
	return <button type="button" title={target.path} data-streamdown="link"
		className="wrap-anywhere appearance-none text-left font-medium text-primary underline"
		onClick={() => files.open(target)}>{children}</button>;
}

export const fileComponents = { ...mdComponents, "course-file": CourseFile };
