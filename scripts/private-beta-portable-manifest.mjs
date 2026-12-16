import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const version = 1;
const domain = "learnharness/private-beta-portable-tree/v1\n";
const maxEntries = 250_000; // Descendants, including directories.
const maxDepth = 64;
const maxPathBytes = 4096;
const maxTotalPathBytes = 64 * 1024 * 1024;
const maxFileBytes = 2 * 1024 ** 3;
const maxBytes = 16 * 1024 ** 3;
const statOptions = { bigint: true };
const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const devices = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/iu;
const footprints = /^(?:\.ds_store|desktop\.ini|thumbs\.db|qa-only-not-for-distribution\.json|first-hop-result\.json|(?:lh[-._])?(?:private-beta[-._])?(?:portable-manifest|product-acceptance)(?:[-._][\da-z-]+)?\.jsonl?)$/iu;

class Refusal extends Error {
	constructor(code) {
		super("Private Beta portable manifest refused: " + code);
		this.code = code;
	}
}
const refuse = code => { throw new Refusal(code); };
const windows = process.platform === "win32";
const spelling = file => windows ? file[0].toUpperCase() + file.slice(1) : file;
const anchored = file => spelling(file) === spelling(fs.realpathSync.native(file));
const identity = (a, b) => a.ino > 0n && a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => identity(a, b) && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size &&
	a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs;
const identityKey = stat => `${stat.dev}:${stat.ino}`;

function safeName(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 255) refuse("UNSAFE_NAME");
	const name = bytes.toString("utf8");
	if (!Buffer.from(name, "utf8").equals(bytes) || name !== name.normalize("NFC") || name === "." || name === ".." ||
		/[\\/:<>"|?*]/u.test(name) || /[. ]$/u.test(name) || [...name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
		devices.test(name.split(".", 1)[0].trimEnd())) refuse("UNSAFE_NAME");
	// No exclusions: the own receipts and common file-manager footprints
	// are refused, not silently left outside the identity calculation.
	if (footprints.test(name)) refuse("FOREIGN_FOOTPRINT");
	return name;
}

function listNames(directory, limit, difference) {
	const scan = fs.opendirSync(directory, { encoding: "buffer", bufferSize: 64 });
	const names = [];
	const folded = new Set();
	try {
		for (let entry; (entry = scan.readSync()) !== null;) {
			if (names.length >= limit) refuse(difference);
			const name = safeName(entry.name);
			// Conservative Unicode folding for package portability, not an
			// assertion that JS implements every filesystem's upcase table.
			const fold = name.toUpperCase().normalize("NFC");
			if (folded.has(fold)) refuse("CASE_COLLISION");
			folded.add(fold);
			names.push({ name, bytes: entry.name });
		}
	} finally { scan.closeSync(); }
	return names.sort((a, b) => Buffer.compare(a.bytes, b.bytes)).map(({ name }) => name);
}

function ordinary(file, device) {
	const stamp = fs.lstatSync(file, statOptions);
	if (stamp.ino <= 0n || stamp.dev !== device || stamp.isSymbolicLink() ||
		(!stamp.isDirectory() && (!stamp.isFile() || stamp.nlink !== 1n))) refuse("UNSAFE_ENTRY");
	if (!anchored(file)) refuse("UNANCHORED_ENTRY");
	return stamp;
}

function recheck(file, before) {
	if (!unchanged(before, ordinary(file, before.dev))) refuse("TREE_CHANGED");
}

function fileDigest(file, before, bytes, io) {
	const handle = fs.openSync(file, openFlags);
	try {
		const checked = () => {
			const now = fs.fstatSync(handle, statOptions);
			if (!now.isFile() || now.nlink !== 1n || !unchanged(before, now)) refuse("TREE_CHANGED");
		};
		checked();
		const hash = createHash("sha256");
		for (let remaining = bytes; remaining > 0;) {
			const length = fs.readSync(handle, io, 0, Math.min(remaining, io.length), null);
			if (length <= 0) refuse("TREE_CHANGED");
			hash.update(io.subarray(0, length));
			remaining -= length;
		}
		if (fs.readSync(handle, io, 0, 1, null) !== 0) refuse("TREE_CHANGED");
		checked();
		recheck(file, before);
		return hash.digest("hex");
	} finally { fs.closeSync(handle); }
}

/** Read the reviewed, quiescent, owned unpacked-package directory only.
 * Format v1 hashes the domain line, `["d",""]` for the root, and JSON-lines
 * rows in unsigned-byte UTF-8 order of complete relative names. A directory
 * row is `["d",path]`; a file row is `["f",path,size,sha256]`. Directory
 * counts exclude the root. Absolute paths, identity, time and order of
 * creation are not in the digest, so a move or byte-identical copy agrees.
 *
 * This is not a trust boundary against a concurrent writer with access to
 * the tree. Node cannot attest every NTFS reparse-point type or enumerate
 * NTFS alternate data streams. Windows acceptance requires a separate native
 * check for reparse points and non-default streams, including the root and all
 * descendants, plus physical anchoring of the local root and its ancestors.
 * Repeat that check at every stage on the same exclusively controlled tree.
 *
 * Only the bounded aggregate receipt is returned; this function never writes.
 * @param {string} root
 */
export function capturePrivateBetaPortableManifest(root) {
	try {
		if (typeof root !== "string" || !path.isAbsolute(root) || path.resolve(root) !== root || path.parse(root).root === root ||
			(windows && !/^[A-Za-z]:\\/u.test(root))) refuse("UNSAFE_ROOT");
		const rootStamp = fs.lstatSync(root, statOptions);
		if (!rootStamp.isDirectory() || rootStamp.isSymbolicLink() || rootStamp.ino <= 0n || !anchored(root)) refuse("UNSAFE_ROOT");

		const rows = [];
		const folders = [];
		const visited = new Set([identityKey(rootStamp)]);
		const io = Buffer.allocUnsafe(128 * 1024);
		let count = 0, pathBytes = 0, files = 0, bytes = 0;

		function visit(directory, relative, before, depth) {
			const names = listNames(directory, maxEntries - count, "LIMIT_EXCEEDED");
			count += names.length;
			recheck(directory, before);
			folders.push({ absolute: directory, before, names });
			if (depth >= maxDepth && names.length !== 0) refuse("LIMIT_EXCEEDED");
			for (const name of names) {
				const portable = relative ? relative + "/" + name : name;
				const key = Buffer.from(portable, "utf8");
				pathBytes += key.length;
				if (key.length > maxPathBytes || pathBytes > maxTotalPathBytes) refuse("LIMIT_EXCEEDED");
				const absolute = path.join(directory, name);
				const relativeNative = path.relative(root, absolute);
				if (!relativeNative || path.isAbsolute(relativeNative) || relativeNative.split(path.sep).join("/") !== portable) {
					refuse("UNANCHORED_ENTRY");
				}
				const stamp = ordinary(absolute, rootStamp.dev);
				const id = identityKey(stamp);
				if (visited.has(id)) refuse("UNSAFE_ENTRY");
				visited.add(id);
				if (stamp.isDirectory()) {
					rows.push({ key, line: ["d", portable] });
					visit(absolute, portable, stamp, depth + 1);
				} else {
					if (stamp.size < 0n || stamp.size > BigInt(maxFileBytes) || BigInt(bytes) + stamp.size > BigInt(maxBytes)) {
						refuse("LIMIT_EXCEEDED");
					}
					const size = Number(stamp.size);
					const digest = fileDigest(absolute, stamp, size, io);
					bytes += size;
					files++;
					rows.push({ key, line: ["f", portable, size, digest], absolute, stamp });
				}
			}
			recheck(directory, before);
		}

		visit(root, "", rootStamp, 0);
		if (rows.length !== count || files + folders.length - 1 !== count) refuse("TREE_CHANGED");
		for (const row of rows) if (row.stamp) recheck(row.absolute, row.stamp);
		// Compare the actual direct membership as well as the directory's
		// identity and metadata. Finish at the anchored root, not a child.
		for (const { absolute, before, names } of folders.reverse()) {
			recheck(absolute, before);
			const actual = listNames(absolute, names.length, "TREE_CHANGED");
			if (actual.length !== names.length || names.some((name, i) => actual[i] !== name)) refuse("TREE_CHANGED");
			recheck(absolute, before);
		}

		const hash = createHash("sha256").update(domain).update('["d",""]\n');
		for (const { line } of rows.sort((a, b) => Buffer.compare(a.key, b.key))) {
			hash.update(JSON.stringify(line)).update("\n");
		}
		return Object.freeze({ version, sha256: hash.digest("hex"), bytes, files, directories: folders.length - 1 });
	} catch (error) {
		if (error instanceof Refusal) throw error;
		// OS errors can expose the host path, so never surface their message.
		return refuse("UNREADABLE_OR_CHANGED");
	}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	// Receipts go to a console or pipe, never directly to a regular file.
	// A shell redirection can truncate a file before JS starts; don't use it
	// on the package. If a caller needs a file, save the receipt separately.
	const mediated = fd => { try { return !fs.fstatSync(fd).isFile(); } catch { return false; } };
	const stdout = mediated(1), stderr = mediated(2);
	try {
		if (!stdout || !stderr || process.argv.length !== 3) refuse("USAGE");
		process.stdout.write(JSON.stringify(capturePrivateBetaPortableManifest(process.argv[2])) + "\n");
	} catch (error) {
		if (stderr) process.stderr.write((error instanceof Refusal ? error.message : "Private Beta portable manifest refused.") + "\n");
		process.exitCode = 2;
	}
}
