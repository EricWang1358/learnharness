"use client";

import { Package, RefreshCw } from "lucide-react";
import { useUiLanguage, useUiText } from "../ui-language";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { BrailleSpinner } from "@/components/braille-spinner";
import { CopyTextButton } from "../dsh/diagnostic-copy";
import { SettingsRow, Toggle } from "./controls.tsx";
import { releasesPage, updateFailure, updatePrompt } from "./update-diagnostics";

export type UpdateHighlights = { version: string; zh: string[]; en: string[] };

/** Observational snapshot from electron/main.cjs; never updater permission. */
export type UpdateState = {
	status: "idle" | "checking" | "available" | "cancelling" | "installing" | "downloading" | "up-to-date" | "downloaded" | "error" | "disabled";
	version: string | null;
	revision: number;
	requiresConfirmation?: boolean;
	highlights?: UpdateHighlights;
	installedHighlights?: UpdateHighlights;
	ticket?: number;
	fullSize?: number;
	estimatedDownloadSize?: number;
	quick?: boolean;
	quickSize?: number;
	preparing?: boolean;
	fallback?: string;
	blocked?: "busy" | "unknown";
	failed?: "check" | "download" | "install";
	errorCode?: string;
	progress?: { transferred: number; total: number | null; bytesPerSecond?: number | null };
};

export function ReleaseHighlights({ notes, version, zh }: {
	notes?: UpdateHighlights; version: string | null; zh: boolean;
}) {
	if (!notes || notes.version !== version) return null;
	return <span role="list" data-testid="release-highlights" aria-label={zh ? "本版亮点" : "What's new"}
		className="my-2 grid gap-1 text-[13px] leading-5 text-foreground">
		{(zh ? notes.zh : notes.en).slice(0, 3).map(line =>
			<span key={line} role="listitem" className="flex items-start gap-2 [overflow-wrap:anywhere]">
				<span aria-hidden="true" className="mt-2 size-1 shrink-0 rounded-full bg-primary" />
				{line}
			</span>)}
	</span>;
}

export const APP_VERSION = process.env.LH_VERSION ?? "";
const HOMEPAGE = process.env.LH_HOMEPAGE ?? "";
export const MANUAL_UPDATE_HINT = "Checking downloads available updates. Downloaded updates install when you quit the app.";
export const AUTO_UPDATE_HINT = "Check at startup and every 24 hours. Turning this off does not stop updates already in progress or ready to install.";
const UPDATE_ERROR = "Couldn’t check for updates. Try again later.";

/** Subscribe before requesting the snapshot. IPC replies and pushes can
 * cross; a revision prevents an older reply from hiding a newer event.
 * The banner shares this read-only observer so late loads recover too. */
export function useUpdateState() {
	const [state, setState] = useState<UpdateState | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		const lh = window.lh;
		if (!lh) return;
		let live = true;
		let revision = -1;
		const accept = (next: UpdateState) => {
			if (!live || next.revision < revision) return;
			revision = next.revision;
			setState(next);
			setFailed(false);
		};
		const off = lh.onUpdateStatus?.(accept);
		void lh.getUpdateState?.().then(accept).catch(() => {
			if (live && revision === -1) setFailed(true);
		});
		return () => { live = false; off?.(); };
	}, []);
	return { state, failed };
}

const mib = (bytes: number) => Number((bytes / 1048576).toFixed(1));

function transferRate(bytes?: number | null) {
	if (!bytes || !Number.isFinite(bytes) || bytes < 0) return "";
	return " · " + (bytes >= 1048576 ? mib(bytes) + " MiB/s" : Math.max(1, Math.round(bytes / 1024)) + " KiB/s");
}

function validDeltaEstimate(state: UpdateState) {
	if (state.quick) return undefined;
	const { estimatedDownloadSize: estimate, fullSize } = state;
	if (typeof estimate !== "number" || !Number.isSafeInteger(estimate) || estimate <= 0) return undefined;
	if (typeof fullSize !== "number" || !Number.isSafeInteger(fullSize) || estimate >= fullSize) return undefined;
	return { estimate, fullSize };
}

function dshStatusText(state: UpdateState, zh: boolean) {
	const version = state.version;
	switch (state.status) {
		case "available": {
			const label = zh ? "发现新版本 " + version : "Version " + version + " available";
			if (state.quick && state.quickSize) return label + (zh ? " · 轻量更新约 " : " · Lightweight update ~") + mib(state.quickSize) + " MiB";
			const delta = validDeltaEstimate(state);
			if (delta) {
				const size = mib(delta.estimate) > 0 ? mib(delta.estimate) + " MiB" : zh ? "不足 0.1 MiB" : "< 0.1 MiB";
				return label + (zh ? " · 预计下载 " : " · Estimated ") + size;
			}
			if (!state.fullSize) return label;
			return label + (zh ? " · 完整包 " : " · Full installer ") + mib(state.fullSize) + " MiB";
		}
		case "downloading": {
			if (state.preparing) return zh ? "正在后台校验并准备新版，可以继续学习。" : "Verifying and preparing in the background. You can keep studying.";
			const p = state.progress;
			if (!p) return zh ? "正在准备下载 " + version + "…" : "Preparing to download " + version + "…";
			if (p.total && p.transferred >= p.total) return zh ? "下载完成，正在校验…" : "Download complete. Verifying…";
			const delta = p.total && state.fullSize && p.total < state.fullSize;
			const label = state.quick ? (zh ? "轻量更新" : "Lightweight update")
				: delta ? (zh ? "差分下载" : "Delta download") : (zh ? "正在下载" : "Downloading");
			const percent = p.total ? " " + Math.floor(100 * p.transferred / p.total) + "%" : "";
			const size = mib(p.transferred) + (p.total ? " / " + mib(p.total) : "") + " MiB";
			return label + percent + " · " + size + transferRate(p.bytesPerSecond);
		}
		case "cancelling": return zh ? "正在取消下载…" : "Cancelling download…";
		case "downloaded":
			if (state.blocked === "busy") return zh ? "课堂或助教还在工作。请等任务结束后再点重启。" : "A lesson or assistant is still working. Restart once it finishes.";
			if (state.blocked) return zh ? "暂时无法确认课堂是否空闲，已暂停重启。请稍后再试。" : "Could not confirm whether the classroom is idle. Restart paused. Try again later.";
			if (state.quick) return zh ? version + " 已准备好。请先保存手头的内容，方便时再重启。" : "Version " + version + " is ready. Save your work and restart when convenient.";
			return zh ? version + " 已就绪，正常退出不会安装。" : "Version " + version + " is ready. Quitting won't install it.";
		case "installing":
			if (state.quick) return zh ? "正在复核新版，确认课堂空闲后重启…" : "Verifying the update and checking for active lessons…";
			return zh ? "正在复核安装包，即将重启…" : "Checking the installer before restarting…";
		case "error": return updateFailure(state.failed ?? "check", state.errorCode, zh).summary;
		default: return null;
	}
}

function deltaEstimateHint(state: UpdateState, zh: boolean) {
	const delta = validDeltaEstimate(state);
	if (delta) {
		const full = mib(delta.fullSize);
		return zh
			? `若差分不可用，需下载完整包 ${full} MiB。`
			: `If a delta update isn’t available, the full installer is ${full} MiB.`;
	}
	return zh ? "暂时无法估算下载量，仍可直接下载。" : "Can’t estimate the download size right now. You can still download.";
}

export function offerHint(state: UpdateState, zh: boolean) {
	if (state.quick) return zh ? "沿用本机 DSH 和依赖。准备期间可继续学习，由你决定何时重启。" : "Reuses DSH and its dependencies. Keep studying and choose when to restart.";
	const estimate = deltaEstimateHint(state, zh);
	if (state.fallback) return updateFailure(state.failed ?? "download", state.fallback, zh).tip + (zh ? "" : " ") + estimate;
	return estimate;
}

function UpdateTroubleshooting({ stage, code, version, target, retry }: {
	stage: NonNullable<UpdateState["failed"]>; code?: string; version: string; target: string | null;
	retry?: () => void;
}) {
	const zh = useUiLanguage() === "zh";
	const issue = updateFailure(stage, code, zh);
	const help = zh ? "可粘贴给 DeepSeek 或其他 AI 助手" : "Paste into DeepSeek or another AI assistant";
	return <span className="mt-1 block min-w-0 max-w-full leading-relaxed [overflow-wrap:anywhere]">
		<span role="status" data-testid="update-status" className="block">
			<span className="flex flex-wrap items-baseline gap-x-2 gap-y-1 font-medium text-foreground">
				{issue.title}
				{issue.code && <code className="min-w-0 rounded bg-muted px-1.5 font-mono text-xs text-muted-foreground">{issue.code}</code>}
			</span>
			<span className="mt-1 block">{issue.tip}</span>
		</span>
		<span className="mt-2.5 flex flex-wrap items-center gap-2">
			{retry && <Button type="button" data-testid="update-check" size="sm" onClick={retry}>
				<RefreshCw size={14} aria-hidden />{zh ? "重新检查" : "Check again"}
			</Button>}
			<CopyTextButton text={updatePrompt(stage, code, version, target, zh)} title={help}
				label={zh ? "复制排查提示词" : "Copy troubleshooting prompt"} />
			<a href={releasesPage} target="_blank" rel="noopener noreferrer" data-testid="release-notes"
				className="underline underline-offset-2 hover:text-foreground">{zh ? "打开 GitHub 发行页" : "Open GitHub releases"}</a>
		</span>
		<span className="mt-1.5 block text-xs">{help}</span>
	</span>;
}

export function UpdateProgress({ state }: { state: UpdateState }) {
	const zh = useUiLanguage() === "zh";
	if (state.status !== "downloading" && state.status !== "cancelling" && state.status !== "installing") return null;
	const p = state.progress;
	const known = p && p.total && p.transferred < p.total;
	return <progress className="mt-2 block h-1.5 w-full overflow-hidden rounded-full accent-foreground"
		aria-label={dshStatusText(state, zh) ?? undefined} max={p?.total ?? 1} value={known ? p.transferred : undefined} />;
}

type UpdateCommandError = { state: UpdateState | null; stage: NonNullable<UpdateState["failed"]> };

function updateActionLabel(state: UpdateState, zh: boolean) {
	if (state.status === "downloaded") {
		if (state.quick) return zh ? "快速重启" : "Quick restart";
		return zh ? "重启安装" : "Restart and install";
	}
	if (state.status === "downloading" || state.status === "cancelling") {
		if (state.quick) return zh ? "取消更新" : "Cancel update";
		return zh ? "取消下载" : "Cancel download";
	}
	if (state.quick) return zh ? "下载并准备" : "Download and prepare";
	if (state.fallback) return zh ? "下载常规更新" : "Download regular update";
	return zh ? "下载更新" : "Download update";
}

export function DshUpdateAction({ state, onFailure }: { state: UpdateState; onFailure?: (error: UpdateCommandError) => void }) {
	const zh = useUiLanguage() === "zh";
	const [failedTicket, setFailedTicket] = useState<number>();
	const { status, ticket } = state;
	if (ticket === undefined || status === "installing") return null;
	const ready = status === "downloaded";
	const stop = status === "downloading" || status === "cancelling";
	if (!ready && !stop && status !== "available") return null;
	const act = () => {
		setFailedTicket(undefined);
		const fail = () => {
			if (!stop && onFailure) onFailure({ state, stage: ready ? "install" : "download" });
			else setFailedTicket(ticket);
		};
		try {
			if (ready) return window.lh?.installUpdate ? window.lh.installUpdate(ticket) : fail();
			const request = stop ? window.lh?.cancelUpdate?.(ticket) : window.lh?.downloadUpdate?.(ticket);
			if (request) void request.catch(fail);
			else fail();
		} catch { fail(); }
	};
	return <span className="inline-flex flex-col items-end gap-1">
		<Button type="button" size="xs" variant={stop ? "outline" : "default"} disabled={status === "cancelling"}
			className="cursor-pointer" data-testid={ready ? "update-restart" : stop ? "update-cancel" : "update-download"} onClick={act}>
			{updateActionLabel(state, zh)}
		</Button>
		{failedTicket === ticket && <span role="alert" className="text-xs text-destructive">{zh ? "操作失败，请重试" : "Couldn’t complete the action. Try again."}</span>}
	</span>;
}

export function updateStatusText(state: UpdateState | null, chinese = false): string | null {
	if (state?.requiresConfirmation) {
		const text = dshStatusText(state, chinese);
		if (text) return text;
	}
	switch (state?.status) {
		case "checking": return "Checking for updates…";
		case "downloading": {
			const label = chinese ? `正在下载 ${state.version ?? "更新"}`
				: state.version ? `Downloading version ${state.version}` : "Downloading an update";
			if (!state.progress) return `${label}…`;
			const { transferred, total } = state.progress;
			if (!total) return `${label} · ${mib(transferred)} MiB`;
			const percent = Math.min(100, Math.floor(100 * transferred / total));
			const size = `${mib(Math.min(transferred, total))} / ${mib(total)} MiB`;
			return `${label} · ${percent}%${chinese ? `（${size}）` : ` (${size})`}`;
		}
		case "up-to-date": return "No newer version was found at the last check.";
		case "downloaded": return `${state.version ? `Version ${state.version}` : "An update"} is ready. It will install when you quit the app.`;
		case "error": return UPDATE_ERROR;
		default: return null;
	}
}

/** Version information is useful everywhere; update controls only belong
 * to a shell with an available updater. Opening this row never checks. */
export function UpdateSettings({
	autoUpdate,
	onAutoUpdateChange,
	version = APP_VERSION,
	homepage = HOMEPAGE,
}: {
	autoUpdate: boolean;
	onAutoUpdateChange: (on: boolean) => void;
	version?: string;
	homepage?: string;
}) {
	const uiText = useUiText();
	const chinese = useUiLanguage() === "zh";
	const { state, failed } = useUpdateState();
	// A rejected IPC request must not replace a newer update or ticket.
	const [rejected, setRejected] = useState<UpdateCommandError>();
	const ipcStage = rejected?.state === state ? rejected.stage : failed ? "check" : undefined;
	const active = state !== null && state.status !== "disabled";
	const busy = state?.status === "checking" || state?.status === "downloading";
	const consent = state?.requiresConfirmation;
	const status = state?.status === "downloaded" ? updateStatusText(state, chinese)
		: ipcStage ? UPDATE_ERROR : updateStatusText(state, chinese);
	const mainBuild = process.env.LH_DSH_MAIN_BUILD;
	const main = useMainUpdate(!!mainBuild);
	const alpha = main.state?.alpha;
	const desktop = process.env.LH_RELEASE_PREFIX === "dsh-";
	const quickFailure = state?.status === "available" && state.fallback && state.fallback !== "DSH_QUICK_RUNTIME";
	const showHelp = !mainBuild && (consent || desktop) && (state?.status === "error" || !!ipcStage || !!quickFailure);
	const keepAction = ipcStage === "download" || ipcStage === "install" || !!quickFailure;
	const notesVersion = (consent && state.version) || version;
	const releaseNotes = !mainBuild && notesVersion && homepage ? `${homepage}/releases/tag/${process.env.LH_RELEASE_PREFIX ?? "v"}${notesVersion}` : null;
	const automaticLabel = consent ? (chinese ? "自动检查更新" : "Automatically check for updates") : uiText("Automatic updates");
	const automaticHint = consent ? (chinese ? "启动时及每 24 小时检查版本。下载和安装均需你确认。" : "Check at startup and every 24 hours. Download and installation each need your confirmation.") : uiText(AUTO_UPDATE_HINT);
	const check = () => {
		setRejected(undefined);
		const fail = () => setRejected({ state, stage: "check" });
		try {
			const request = window.lh?.checkForUpdates?.();
			if (request) void request.catch(fail);
			else fail();
		} catch { fail(); }
	};

	return (
		<>
			<SettingsRow
				label={desktop ? <span className="dsh-setting-label"><Package size={17} aria-hidden />{uiText("Version")} · {mainBuild ? "Main" : "Release"} {version}{mainBuild && alpha ? `-alpha.${alpha}` : ""}</span>
					: `${uiText("Version")} ${version || "unknown"}`}
				testid="row-version"
				hint={
					<>
						{showHelp ? <UpdateTroubleshooting stage={ipcStage ?? state?.failed ?? (quickFailure ? "download" : "check")}
							retry={(!keepAction || quickFailure) && !busy ? check : undefined}
							code={ipcStage ? "DSH_UPDATE_IPC" : state?.errorCode ?? state?.fallback} version={version} target={state?.version ?? null} />
							: status && <span className="block" role="status" data-testid="update-status">{uiText(status)}</span>}
						{consent && showHelp && quickFailure && !ipcStage && status && (
							<span className="mt-1.5 block">
								<span className="block">{uiText(status)}</span>
								<span className="block">{deltaEstimateHint(state, chinese)}</span>
							</span>
						)}
						{mainBuild && <span className="dsh-build-id">{mainBuild}</span>}
						{mainBuild && <span className="block">{uiText("跟随本机 main 最新成功构建，独立于 Release 更新。")}</span>}
						{active && !consent && <span className="block">{uiText(MANUAL_UPDATE_HINT)}</span>}
						{active && consent && <UpdateProgress state={state} />}
						{!mainBuild && !showHelp && state && (desktop || consent) &&
							<ReleaseHighlights notes={state.version ? state.highlights : state.installedHighlights} version={notesVersion} zh={chinese} />}
						{consent && state.status === "available" && !showHelp && <span className="block">{offerHint(state, chinese)}</span>}
						{!showHelp && releaseNotes && <a href={releaseNotes} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:text-foreground hover:underline" data-testid="release-notes">{uiText("Release notes")}</a>}
					</>
				}
			>
				{active && (!showHelp || keepAction) && (consent && ["available", "downloading", "cancelling", "downloaded", "installing"].includes(state.status) ?
					<DshUpdateAction state={state} onFailure={setRejected} /> : state.status === "downloaded" ? (
					<Button type="button" size="xs" className="cursor-pointer" data-testid="update-restart" onClick={() => window.lh?.installUpdate?.()}>{uiText("Restart")}</Button>
				) : (
					<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" data-testid="update-check" disabled={busy} aria-busy={busy} onClick={check}>
						{busy && <BrailleSpinner label={state.status === "downloading" ? uiText("Downloading update") : uiText("Checking for updates")} />}
						{uiText("Check for updates")}
					</Button>
				))}
			</SettingsRow>
			{mainBuild && <MainUpdates zh={chinese} {...main} />}
			{active && (
				<SettingsRow label={desktop ? <span className="dsh-setting-label"><RefreshCw size={17} aria-hidden />{automaticLabel}</span> : automaticLabel} hint={automaticHint} testid="row-auto-update">
					<Toggle checked={autoUpdate} label={consent ? automaticLabel : uiText("auto update")} onChange={onAutoUpdateChange} />
				</SettingsRow>
			)}
		</>
	);
}

const stages = {
	idle: ["", ""],
	check: ["1/6 检查 GitHub main", "1/6 Checking GitHub main"],
	fetch: ["2/6 拉取源码", "2/6 Fetching source"],
	deps: ["3/6 安装依赖", "3/6 Installing dependencies"],
	build: ["4/6 构建并运行冒烟测试", "4/6 Building and running smoke tests"],
	verify: ["5/6 核对构建版本", "5/6 Verifying build"],
	switch: ["6/6 更新快捷方式", "6/6 Switching shortcuts"],
	clean: ["正在清理", "Cleaning up"],
	preview: ["本机为预览版，等待 GitHub main 合入更新功能。", "Local preview. Waiting for the updater to land on main."],
	latest: ["已是最新版本", "Up to date"],
	unverified: ["已保留当前版本。无法确认 GitHub main 包含本机版本的提交，可能是本机领先或分支已分叉。请先核对并同步提交，再检查更新。", "Current build kept. GitHub main could not be verified to include this build’s commit. Your build may be ahead or the branches may have diverged. Check and sync the commits before retrying."],
	ready: ["请完全退出后从 Main 快捷方式重新打开。", "Quit and reopen from the Main shortcut."],
	error: ["操作失败，请检查网络、Git、npm 和磁盘空间后重试。", "Failed. Check network, Git, npm and free space, then retry."],
};
export type MainUpdateState = { phase: keyof typeof stages; failed?: keyof typeof stages; busy: boolean; keep: boolean; previous: string | null; alpha?: number };

function useMainUpdate(enabled: boolean) {
	const [state, setState] = useState<MainUpdateState | null>(null);
	const [op, setOp] = useState("get");
	useEffect(() => {
		if (!enabled) return;
		let live = true;
		let timer: ReturnType<typeof setTimeout>;
		async function request(action: string) {
			try {
				const next = await window.lh?.mainUpdate?.(action);
				if (!live || !next) return;
				setState(next);
				if (next.busy) timer = setTimeout(() => void request("get"), 800);
				else if (op !== "get") setOp("get");
			} catch {
				if (live) { setOp("get"); setState(old => ({ phase: "error", busy: false, keep: false, previous: null, alpha: old?.alpha })); }
			}
		}
		void request(op);
		return () => { live = false; clearTimeout(timer); };
	}, [enabled, op]);
	const locked = !state || state.busy || state.phase === "ready" || op !== "get";
	return { state, locked, setOp };
}

function MainUpdates({ zh, state, locked, setOp }: { zh: boolean } & ReturnType<typeof useMainUpdate>) {
	const [expanded, setExpanded] = useState(false);
	const stepsId = useId();
	const lang = zh ? 0 : 1;
	return <>
		<SettingsRow label={zh ? "更新 Main" : "Update Main"} hint={<>
			{zh ? "从 GitHub 获取新版并在本机编译，约需几分钟。" : "Build the latest Main from GitHub on this computer. This may take a few minutes."}
			<button type="button" className="ml-1 text-foreground underline underline-offset-2" aria-expanded={expanded} aria-controls={stepsId}
				onClick={() => setExpanded(!expanded)}>{expanded ? (zh ? "收起步骤" : "Hide steps") : (zh ? "更新步骤" : "Show steps")}</button>
			<span id={stepsId} hidden={!expanded}>
				<span className="mt-2 block">{zh ? "1. 确保已安装 Git 和 npm，并能访问 GitHub。" : "1. Install Git and npm and make sure GitHub is reachable."}</span>
				<span className="mt-1 block">{zh ? "2. 点击「检查并更新 Main」。只有远端包含当前提交且有新版时，才会下载源码、编译并测试。分叉时保留当前版本。" : "2. Select “Check and update Main”. Source is downloaded, built and tested only when GitHub main extends this build. Diverged builds stay unchanged."}</span>
				<span className="mt-1 block">{zh ? "3. 更新完成后，完全退出应用，再从 Main 快捷方式打开。正式版、课程和本地源码不受影响。" : "3. When ready, quit the app and reopen it from the Main shortcut. Release, courses and local source files stay unchanged."}</span>
			</span>
			<span role="status" className="block">
				{state?.failed && stages[state.failed][lang] + " · "}{state && stages[state.phase][lang]}
				{state?.busy && <progress className="block w-full" aria-label={stages[state.phase][lang]} />}
			</span>
		</>}>
			<Button type="button" size="xs" disabled={locked} onClick={() => setOp("update")}>{zh ? "检查并更新 Main" : "Check and update Main"}</Button>
		</SettingsRow>
		<SettingsRow label={zh ? "保留上一版" : "Keep previous build"} hint={zh ? "关闭后自动清理托管旧版。回退仅切换程序，不回滚课程。" : "Turning off removes managed old builds. Rollback only switches the app."}>
			{state?.previous && <Button type="button" variant="outline" size="xs" disabled={locked} onClick={() => setOp("rollback")}>{zh ? "回退" : "Roll back"} {state.previous.slice(0, 10)}</Button>}
			<input type="checkbox" aria-label={zh ? "保留上一版" : "Keep previous build"} disabled={locked} checked={!!state?.keep} onChange={e => setOp(e.target.checked ? "keep" : "discard")} />
		</SettingsRow>
	</>;
}
