"use strict";

const { createHtmlPreviews } = require("./dsh-html-preview.cjs");

// Renderer messages never contain absolute paths or the picker capability.
// Both folder selection and the final shell action are main-process owned.
function registerWorkspace({ ipcMain, BrowserWindow, session, trustedAppWindows, trustedSender, dialog, shell, origin, secret, openDsh, hideDsh, dictate, request = fetch }) {
	const handle = (name, fn) => ipcMain.handle(name, (event, ...args) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!trustedAppWindows.has(win) || !trustedSender(event, origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		return fn(win, ...args);
	});
	const workspace = async body => {
		const response = await request(origin + "/api/dsh-workspace", {
			method: "POST", redirect: "error",
			headers: { "content-type": "application/json", "x-lh-workspace": "1", "x-learnharness-desktop": secret, "x-lh-picker": secret },
			body: JSON.stringify(body),
		});
		const data = await response.json();
		if (!response.ok) throw new Error(data?.error || "无法访问工作区");
		return data;
	};
	handle("lh:workspace:select", async win => {
		const { canceled, filePaths } = await dialog.showOpenDialog(win, {
			title: "选择学习工作区", buttonLabel: "使用此文件夹", properties: ["openDirectory", "createDirectory"],
		});
		if (canceled || !filePaths?.length) return null;
		const { space } = await workspace({ action: "register", root: filePaths[0] });
		return space.id;
	});
	handle("lh:workspace:open", async (_win, space, at) => {
		if (typeof space !== "string" || typeof at !== "string") throw new Error("工作区目录无效");
		const { folder } = await workspace({ action: "folder", space, at });
		const error = await shell.openPath(folder);
		if (error) throw new Error("无法打开目录，请确认文件夹存在。");
	});
	const previews = createHtmlPreviews({ BrowserWindow, session });
	handle("lh:workspace:preview-html", previews.open);
	handle("lh:workspace:close-html", previews.close);
	handle("lh:workspace:dsh", (win, space) => {
		if (space !== undefined && (typeof space !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/u.test(space))) {
			throw new Error("工作区编号无效");
		}
		return openDsh(win, space);
	});
	handle("lh:workspace:hide", win => hideDsh(win));
	handle("lh:workspace:voice-start", win => dictate(win));
	handle("lh:workspace:voice-append", (win, ticket, text) =>
		typeof ticket === "string" && typeof text === "string" && dictate(win, ticket, text));
}
module.exports = { registerWorkspace };
