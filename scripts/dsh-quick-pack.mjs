import fs from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import quick from "../electron/dsh-quick-files.cjs";
import updates from "../electron/dsh-windows-updates.cjs";

const { EXE, ASAR, CATALOG, SERVER, BLOCK, hash, fingerprint, inventory, groups, catalog, validDescriptor } = quick;
const compress = input => brotliCompressSync(input, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });

// Bind the local inventory to the running asar. Only the small application
// inventory goes in the installer; 26k+ dependency files reduce to one ID.
export function addQuickCatalog(server, stage, config) {
	const { version } = config.extraMetadata;
	const { files, runtime, node } = inventory(server, config.electronVersion);
	const data = compress(JSON.stringify({ version, runtime, files }));
	catalog(data, version, runtime);
	const from = join(stage, "dsh-app.br");
	fs.writeFileSync(from, data, { flag: "wx" });
	config.extraResources.push({ from, to: "dsh-app.br" });
	config.extraMetadata.dshQuick = {
		format: 1, version, electron: config.electronVersion, node, runtime,
		catalog: hash(data), groups: groups(files).map(fingerprint),
	};
}

// Capture the actual Electron distribution before the builder patches it.
// Packaging also works on hosts that omit the development Electron binary.
export function afterExtract({ appOutDir, packager }) {
	const raw = fs.readFileSync(join(appOutDir, "electron.exe"));
	const blocks = [];
	for (let offset = 0; offset < raw.length; offset += BLOCK) {
		blocks.push(hash(raw.subarray(offset, offset + BLOCK)));
	}
	const stage = dirname(packager.config.nsis.include);
	fs.writeFileSync(join(stage, "electron-blocks.json"), JSON.stringify(blocks), { flag: "wx" });
}

// Electron embeds the application integrity resource in its exe. Ship the
// complete affected blocks against the pristine Electron binary, including
// any product resources. Never weaken the fuse or modify a live binary.
function executable(target, pristine) {
	const body = fs.readFileSync(target);
	const base = JSON.parse(fs.readFileSync(pristine, "utf8"));
	const blocks = [];
	for (let offset = 0; offset < body.length; offset += BLOCK) {
		const data = body.subarray(offset, offset + BLOCK);
		if (hash(data) !== base[offset / BLOCK]) blocks.push([offset, data.toString("base64")]);
	}
	if (blocks.length > 256) throw new Error("Unexpected Electron binary layout for lightweight update");
	return { size: body.length, hash: hash(body), blocks };
}

function fixedShell(root) {
	const files = [];
	function walk(dir) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = join(dir, entry.name);
			const name = relative(root, file).split(sep).join("/");
			if ([EXE, ASAR, CATALOG, "resources/server"].includes(name)) continue;
			if (entry.isDirectory()) walk(file);
			else if (entry.isFile()) files.push([name, hash(fs.readFileSync(file))]);
			else throw new Error("Unexpected link in desktop package");
		}
	}
	walk(root);
	return files;
}

// One target pack, independent of the previously installed release. Parts
// are independently authenticated, so unchanged groups need no request.
export function writeQuickPack(root, pristine, local, output) {
	const { version, runtime } = local;
	const data = fs.readFileSync(join(root, CATALOG));
	if (hash(data) !== local.catalog) throw new Error("Wrong Windows application catalog");
	const { files } = catalog(data, version, runtime);
	const buffers = [compress(JSON.stringify({
		version, runtime, catalog: data.toString("base64"), shell: fixedShell(root),
		asar: fs.readFileSync(join(root, ASAR)).toString("base64"), exe: executable(join(root, EXE), pristine),
	}))];
	for (const rows of groups(files)) {
		const bytes = rows.map(([name, digest]) => {
			const value = fs.readFileSync(join(root, SERVER, name));
			if (hash(value) !== digest) throw new Error("Application changed after packing");
			return value;
		});
		buffers.push(compress(Buffer.concat(bytes)));
	}
	const parts = buffers.map((part, i) => ({ size: part.length, hash: hash(part), ...(i && { content: local.groups[i - 1] }) }));
	const contents = Buffer.concat(buffers);
	const descriptor = { format: 1, runtime, size: contents.length, parts };
	if (!validDescriptor(descriptor)) throw new Error("Invalid lightweight update size");
	const name = updates.quickName(version);
	fs.writeFileSync(join(output, name), contents);
	return { name, descriptor };
}
