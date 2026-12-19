import release from "../../dsh-windows.json";
import codes from "../../electron/dsh-update-codes.json";

const stages = {
	check: ["检查更新失败", "Update check failed"],
	download: ["下载更新失败", "Update download failed"],
	install: ["安装更新失败", "Update installation failed"],
};
type Stage = keyof typeof stages;

const guidance: Record<string, [string, string]> = {
	runtime: ["新版需要更新 DSH 底层或桌面运行环境，请选择常规安装。", "This release needs a newer DSH or desktop runtime. Use the regular installer."],
	localRuntime: ["本机程序文件与当前版本不一致。可以通过常规安装修复。", "Local application files differ from this version. A regular installation can repair them."],
	light: ["轻量包不兼容或未通过校验。请重新检查或选择常规安装。", "The lightweight package is incompatible or failed verification. Check again or use the regular installer."],
	rolledBack: ["新版未能启动，已恢复原版本。请稍后重新检查，或从发行页获取完整安装包。", "The new version failed to start. The previous version has been restored. Check later or use the full installer."],
	offline: ["网络已断开。请连接网络后重新检查。", "You’re offline. Reconnect and check again."],
	interrupted: ["连接中断。请等待网络稳定后重试，或换个网络对比。", "The connection was interrupted. Retry on a stable connection or compare another network."],
	dns: ["无法解析更新域名。请先打开发行页，若也打不开，请检查 DNS 或换个网络。", "The update host could not be resolved. Open the releases page. If it also fails, check DNS or try another network."],
	proxy: ["代理连接失败。请确认代理正在运行，检查 GitHub 及其下载域名的代理规则。", "The proxy connection failed. Check that the proxy is running and its rules cover GitHub and its download hosts."],
	proxyAuth: ["代理要求身份验证。请在代理客户端完成验证，再重新检查。", "The proxy requires authentication. Sign in to your proxy and check again."],
	timeout: ["连接 GitHub 更新服务超时。请先打开发行页。若使用代理，请检查 GitHub 和下载域名的分流规则。", "The GitHub update request timed out. Open the releases page. If you use a proxy, check routing for GitHub and its download hosts."],
	connection: ["无法连接 GitHub 更新服务。请打开发行页或换个网络对比，使用代理时也请检查分流规则。", "Could not reach the GitHub update service. Try the releases page or another network. If using a proxy, check its routing rules."],
	redirect: ["下载地址跳转次数过多。请检查网络是否需要网页登录，再打开发行页重试。", "Too many redirects. Check whether your network requires a browser sign-in, then retry from the releases page."],
	tls: ["无法建立可信的 HTTPS 连接。请核对系统时间和网络证书设置，保留证书校验。", "The HTTPS connection failed. Check the system clock and network certificates. Keep certificate verification enabled."],
	denied: ["更新请求被拒绝。请用浏览器打开发行页，检查当前网络是否允许访问 GitHub 下载。", "The update request was denied. Open the releases page and check whether your network allows GitHub downloads."],
	missing: ["未找到对应的更新文件。请稍后重试，若仍失败，请把版本和错误码反馈给维护者。", "The update file was not found. Retry later. If it persists, report the version and code to the maintainer."],
	rate: ["请求过于频繁，更新服务已限流。请稍后再检查，避免连续点击。", "The update service is rate limiting requests. Wait before checking again."],
	service: ["更新服务或网关暂时异常。请稍后重试，若仍失败可换个网络对比。", "The update service or gateway returned an error. Retry later or compare another network."],
	request: ["更新请求未被接受。请打开发行页，若仍失败，请反馈版本和错误码。", "The update request was not accepted. Open the releases page and report the version and code if the problem persists."],
	manifest: ["收到的版本清单格式异常。请确认网络没有跳转到登录页。如反复出现，请联系维护者。", "The update manifest is invalid. Check for a network sign-in page. If this persists, contact the maintainer."],
	verify: ["安装包未通过校验。请重新检查并下载更新，不要手动运行这个文件。", "Installer verification failed. Check again and download a fresh copy. Do not run this file manually."],
	localFile: ["找不到更新所需的本地文件。请重新检查更新，并确认缓存未被清理。", "A local update file is missing. Check for updates again and see whether the cache was cleared."],
	space: ["磁盘空间不足。请为完整安装包和解压文件腾出空间，再重新检查。", "Not enough disk space. Free space for the full installer and extracted files, then check again."],
	permission: ["无法访问更新文件。请检查更新缓存和安装目录的读写权限，再重试。", "Cannot access update files. Check permissions for the update cache and installation folder, then retry."],
	busy: ["更新文件正被占用。请关闭占用它的程序，再重新检查。", "An update file is in use. Close the program using it, then check again."],
	ipc: ["设置页无法联系桌面更新器。请保存进度后完全退出应用，再重新打开。", "Settings could not reach the desktop updater. Save your work, quit the app completely and reopen it."],
	check: ["未能取得 GitHub 的版本信息，具体原因未知。请先打开发行页，再重新检查。", "Could not retrieve version information from GitHub. The cause is unknown. Open the releases page, then check again."],
	download: ["未能完成下载，具体原因未知。请检查网络和磁盘空间，再重新检查更新。", "The download did not finish. The cause is unknown. Check your connection and disk space, then check for updates again."],
	install: ["未能完成安装，具体原因未知。请重新检查更新，确认安装包可用。", "The installation did not complete. The cause is unknown. Check for updates again to verify the installer."],
};

export const releasesPage = release.homepage + "/releases/latest";
const manifest = releasesPage + "/download/" + release.channel + ".yml";

export function updateFailure(stage: Stage, rawCode: string | undefined, zh: boolean) {
	const lang = zh ? 0 : 1;
	const known = rawCode && Object.hasOwn(codes, rawCode) ? codes[rawCode as keyof typeof codes] : undefined;
	const http = rawCode && /^HTTP [45]\d\d$/.test(rawCode);
	const code = known || http ? rawCode : undefined;
	const kind = known ?? (http ? rawCode.startsWith("HTTP 5") ? "service" : "request" : stage);
	const title = stages[stage][lang]!;
	const tip = (guidance[kind] ?? guidance[stage]!)[lang];
	return { title, code, tip, kind, summary: [title, code, tip].filter(Boolean).join(" · ") };
}

/** Build only from public product metadata and bounded fields. Never include
 * a live URL (GitHub redirects are signed), logs, system settings or paths. */
export function updatePrompt(stage: Stage, code: string | undefined, version: string, target: string | null, zh: boolean) {
	const issue = updateFailure(stage, code, zh);
	const valid = (v: string | null) => v && /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-alpha\.\d{1,8})?$/.test(v);
	const build = (valid(version) ? version : release.version) + (valid(target) ? " → " + target : "");
	const network = stage !== "install" && !["space", "permission", "busy", "localFile", "verify", "ipc", "runtime", "localRuntime", "light"].includes(issue.kind);
	return [
		zh ? "请帮我排查 Windows x64 的 LearnHarness DSH Release " + build + " 更新问题。" : "Help me troubleshoot a LearnHarness DSH Release " + build + " update on Windows x64.",
		issue.title + " · " + (issue.code ?? (zh ? "没有可识别的错误码" : "No recognized error code")),
		issue.tip,
		(zh ? "官方发行页 " : "Releases ") + releasesPage,
		network && (zh ? "版本清单 " : "Version manifest ") + manifest,
		network && (zh
			? "请比较浏览器打开发行页、取得小型版本清单和应用内检查的结果。若使用代理，请核对 github.com 和跳转后的下载域名（如 release-assets.githubusercontent.com）的分流规则。根据证据区分网络、代理和服务端问题。"
			: "Compare opening the releases page, fetching the small manifest and checking in the app. If using a proxy, compare routing for github.com and download hosts such as release-assets.githubusercontent.com. Distinguish network, proxy and service errors based on evidence."),
		zh ? "请先针对这一步给出最简单的只读检查，逐步说明如何判断结果。不要索取完整日志、凭据或带签名的链接，不要改系统设置、关闭安全校验或运行安装包。"
			: "Start with simple read-only checks for this failure and explain how to interpret each result. Do not request full logs, credentials or signed URLs, change system settings, disable security checks or run an installer.",
	].filter(Boolean).join("\n");
}
