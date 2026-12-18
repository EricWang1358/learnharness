"use client";

import { Package, RefreshCw } from "lucide-react";
import { useUiLanguage, useUiText } from "../ui-language";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { BrailleSpinner } from "@/components/braille-spinner";
import { SettingsRow, Toggle } from "./controls.tsx";

/** Observational snapshot from electron/main.cjs; never updater permission. */
export type UpdateState = {
	status: "idle" | "checking" | "available" | "cancelling" | "installing" | "downloading" | "up-to-date" | "downloaded" | "error" | "disabled";
	version: string | null;
	revision: number;
	requiresConfirmation?: boolean;
	ticket?: number;
	fullSize?: number;
	failed?: "check" | "download" | "install";
	progress?: { transferred: number; total: number | null; bytesPerSecond?: number | null };
};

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

function dshStatusText(state: UpdateState, zh: boolean) {
	const version = state.version;
	switch (state.status) {
		case "available": {
			const label = zh ? "发现新版本 " + version : "Version " + version + " available";
			if (!state.fullSize) return label;
			return label + (zh ? " · 完整包 " : " · Full installer ") + mib(state.fullSize) + " MiB";
		}
		case "downloading": {
			const p = state.progress;
			if (!p) return zh ? "正在准备下载 " + version + "…" : "Preparing to download " + version + "…";
			if (p.total && p.transferred >= p.total) return zh ? "下载完成，正在校验…" : "Download complete. Verifying…";
			const delta = p.total && state.fullSize && p.total < state.fullSize;
			const label = delta ? (zh ? "差分下载" : "Delta download") : (zh ? "正在下载" : "Downloading");
			const percent = p.total ? " " + Math.floor(100 * p.transferred / p.total) + "%" : "";
			const size = mib(p.transferred) + (p.total ? " / " + mib(p.total) : "") + " MiB";
			return label + percent + " · " + size + transferRate(p.bytesPerSecond);
		}
		case "cancelling": return zh ? "正在取消下载…" : "Cancelling download…";
		case "downloaded": return zh ? version + " 已就绪，正常退出不会安装。" : "Version " + version + " is ready. Quitting won't install it.";
		case "installing": return zh ? "正在复核安装包，即将重启…" : "Checking the installer before restarting…";
		case "error":
			if (state.failed === "download") return zh ? "下载未完成，请检查网络和磁盘空间后重试。" : "Download failed. Check your connection and disk space, then retry.";
			if (state.failed === "install") return zh ? "无法验证安装包，请重新检查更新。" : "Couldn’t verify the installer. Check for updates again.";
			return null;
		default: return null;
	}
}

export function UpdateProgress({ state }: { state: UpdateState }) {
	const zh = useUiLanguage() === "zh";
	if (state.status !== "downloading" && state.status !== "cancelling" && state.status !== "installing") return null;
	const p = state.progress;
	const known = p && p.total && p.transferred < p.total;
	return <progress className="mt-2 block h-1.5 w-full overflow-hidden rounded-full accent-foreground"
		aria-label={dshStatusText(state, zh) ?? undefined} max={p?.total ?? 1} value={known ? p.transferred : undefined} />;
}

export function DshUpdateAction({ state }: { state: UpdateState }) {
	const zh = useUiLanguage() === "zh";
	const [failedTicket, setFailedTicket] = useState<number>();
	const { status, ticket } = state;
	if (ticket === undefined || status === "installing") return null;
	const ready = status === "downloaded";
	const stop = status === "downloading" || status === "cancelling";
	if (!ready && !stop && status !== "available") return null;
	const act = () => {
		setFailedTicket(undefined);
		if (ready) return window.lh?.installUpdate?.(ticket);
		const request = stop ? window.lh?.cancelUpdate?.(ticket) : window.lh?.downloadUpdate?.(ticket);
		if (request) void request.catch(() => setFailedTicket(ticket));
		else setFailedTicket(ticket);
	};
	return <span className="inline-flex flex-col items-end gap-1">
		<Button type="button" size="xs" variant={stop ? "outline" : "default"} disabled={status === "cancelling"}
			className="cursor-pointer" data-testid={ready ? "update-restart" : stop ? "update-cancel" : "update-download"} onClick={act}>
			{ready ? (zh ? "重启安装" : "Restart and install") : stop ? (zh ? "取消下载" : "Cancel download") : (zh ? "下载更新" : "Download update")}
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
	const [checkFailed, setCheckFailed] = useState(false);
	useEffect(() => setCheckFailed(false), [state]);
	const active = state !== null && state.status !== "disabled";
	const busy = state?.status === "checking" || state?.status === "downloading";
	const consent = state?.requiresConfirmation;
	const status = state?.status === "downloaded" ? updateStatusText(state, chinese)
		: failed || checkFailed ? UPDATE_ERROR : updateStatusText(state, chinese);
	const mainBuild = process.env.LH_DSH_MAIN_BUILD;
	const desktop = process.env.LH_RELEASE_PREFIX === "dsh-";
	const notesVersion = (consent && state.version) || version;
	const releaseNotes = !mainBuild && notesVersion && homepage ? `${homepage}/releases/tag/${process.env.LH_RELEASE_PREFIX ?? "v"}${notesVersion}` : null;
	const automaticLabel = consent ? (chinese ? "自动检查更新" : "Automatically check for updates") : uiText("Automatic updates");
	const automaticHint = consent ? (chinese ? "启动时及每 24 小时检查版本。下载和安装均需你确认。" : "Check at startup and every 24 hours. Download and installation each need your confirmation.") : uiText(AUTO_UPDATE_HINT);
	const check = () => {
		setCheckFailed(false);
		void window.lh?.checkForUpdates?.().catch(() => setCheckFailed(true));
	};

	return (
		<>
			<SettingsRow
				label={desktop ? <span className="dsh-setting-label"><Package size={17} aria-hidden />{uiText("Version")} · {mainBuild ? "Main" : "Release"} {version}</span>
					: `${uiText("Version")} ${version || "unknown"}`}
				testid="row-version"
				hint={
					<>
						{status && <span className="block" role="status" data-testid="update-status">{uiText(status)}</span>}
						{mainBuild && <span className="dsh-build-id">{mainBuild}</span>}
						{mainBuild && <span className="block">{uiText("跟随本机 main 最新成功构建，独立于 Release 更新。")}</span>}
						{active && !consent && <span className="block">{uiText(MANUAL_UPDATE_HINT)}</span>}
						{active && consent && <UpdateProgress state={state} />}
						{consent && state.status === "available" && <span className="block">{chinese ? "优先下载差分，实际流量可能更小。" : "Delta updates may use less data."}</span>}
						{releaseNotes && <a href={releaseNotes} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:text-foreground hover:underline" data-testid="release-notes">{uiText("Release notes")}</a>}
					</>
				}
			>
				{active && (consent && ["available", "downloading", "cancelling", "downloaded", "installing"].includes(state.status) ?
					<DshUpdateAction state={state} /> : state.status === "downloaded" ? (
					<Button type="button" size="xs" className="cursor-pointer" data-testid="update-restart" onClick={() => window.lh?.installUpdate?.()}>{uiText("Restart")}</Button>
				) : (
					<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" data-testid="update-check" disabled={busy} aria-busy={busy} onClick={check}>
						{busy && <BrailleSpinner label={state.status === "downloading" ? uiText("Downloading update") : uiText("Checking for updates")} />}
						{uiText("Check for updates")}
					</Button>
				))}
			</SettingsRow>
			{mainBuild && <MainUpdates zh={chinese} />}
			{active && (
				<SettingsRow label={desktop ? <span className="dsh-setting-label"><RefreshCw size={17} aria-hidden />{automaticLabel}</span> : automaticLabel} hint={automaticHint} testid="row-auto-update">
					<Toggle checked={autoUpdate} label={consent ? automaticLabel : uiText("auto update")} onChange={onAutoUpdateChange} />
				</SettingsRow>
			)}
		</>
	);
}

const stages = {
	idle: ["需 Git 和 npm，自动清理临时构建。", "Requires Git and npm. Temporary builds are removed automatically."],
	check: ["1/6 检查 GitHub main", "1/6 Checking GitHub main"],
	fetch: ["2/6 拉取源码", "2/6 Fetching source"],
	deps: ["3/6 安装依赖", "3/6 Installing dependencies"],
	build: ["4/6 构建并运行冒烟测试", "4/6 Building and running smoke tests"],
	verify: ["5/6 核对构建版本", "5/6 Verifying build"],
	switch: ["6/6 更新快捷方式", "6/6 Switching shortcuts"],
	clean: ["正在清理", "Cleaning up"],
	preview: ["本机为预览版，等待 GitHub main 合入更新功能。", "Local preview. Waiting for the updater to land on main."],
	latest: ["已是最新版本", "Up to date"],
	ready: ["请完全退出后从 Main 快捷方式重新打开。", "Quit and reopen from the Main shortcut."],
	error: ["操作失败，请检查网络、Git、npm 和磁盘空间后重试。", "Failed. Check network, Git, npm and free space, then retry."],
};
export type MainUpdateState = { phase: keyof typeof stages; failed?: keyof typeof stages; busy: boolean; keep: boolean; previous: string | null };

function MainUpdates({ zh }: { zh: boolean }) {
	const [state, setState] = useState<MainUpdateState | null>(null);
	const [op, setOp] = useState("get");
	useEffect(() => {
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
				if (live) { setOp("get"); setState({ phase: "error", busy: false, keep: false, previous: null }); }
			}
		}
		void request(op);
		return () => { live = false; clearTimeout(timer); };
	}, [op]);
	const locked = !state || state.busy || state.phase === "ready" || op !== "get";
	const lang = zh ? 0 : 1;
	return <>
		<SettingsRow label={zh ? "更新 Main" : "Update Main"} hint={<span role="status">
			{state?.failed && stages[state.failed][lang] + " · "}{state && stages[state.phase][lang]}
			{state?.busy && <progress className="block w-full" aria-label={stages[state.phase][lang]} />}
		</span>}>
			<Button type="button" size="xs" disabled={locked} onClick={() => setOp("update")}>{zh ? "一键更新" : "Update now"}</Button>
		</SettingsRow>
		<SettingsRow label={zh ? "保留上一版" : "Keep previous build"} hint={zh ? "关闭后自动清理托管旧版。回退仅切换程序，不回滚课程。" : "Turning off removes managed old builds. Rollback only switches the app."}>
			{state?.previous && <Button type="button" variant="outline" size="xs" disabled={locked} onClick={() => setOp("rollback")}>{zh ? "回退" : "Roll back"} {state.previous.slice(0, 10)}</Button>}
			<input type="checkbox" aria-label={zh ? "保留上一版" : "Keep previous build"} disabled={locked} checked={!!state?.keep} onChange={e => setOp(e.target.checked ? "keep" : "discard")} />
		</SettingsRow>
	</>;
}
