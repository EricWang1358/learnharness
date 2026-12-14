const path = require("node:path");

/** Resolve from the installed Resources/server directory, independent of PATH. */
function bundledDsh(serverRoot) {
	const directory = path.join(serverRoot, "dsh");
	return {
		LH_DSH_RUNTIME_DIR: directory,
		LH_DSH_NODE: path.join(directory, process.platform === "win32" ? "node.exe" : "node"),
	};
}

module.exports = { bundledDsh };
