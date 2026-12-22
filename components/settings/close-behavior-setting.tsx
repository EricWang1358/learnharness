"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AppWindow } from "lucide-react";
import { useUiText } from "../ui-language";
import { SettingsRow, SettingsSegmentedControl } from "./controls.tsx";

export type MainCloseBehavior = "ask" | "exit" | "tray";

export interface MainCloseBehaviorBridge {
	get: () => Promise<MainCloseBehavior>;
	set: (value: MainCloseBehavior) => Promise<void>;
}

type BehaviorState = {
	value: MainCloseBehavior | null;
	phase: "loading" | "ready" | "saving";
	error:
		| { kind: "read" }
		| { kind: "write"; failedValue: MainCloseBehavior }
		| null;
};

const INITIAL_STATE: BehaviorState = { value: null, phase: "loading", error: null };

function parseBehavior(value: unknown): MainCloseBehavior {
	return value === "ask" || value === "exit" || value === "tray" ? value : "ask";
}

function resolveBridge(): MainCloseBehaviorBridge | null {
	if (typeof window === "undefined") return null;
	const candidate = window.lh?.mainCloseBehavior;
	if (!candidate || typeof candidate.get !== "function" || typeof candidate.set !== "function") return null;
	return candidate;
}

/**
 * Windows Main close-window preference row inside General settings.
 * Renders only when the Main tray preload bridge is exposed on window.lh.
 */
export function MainCloseBehaviorSetting() {
	const uiText = useUiText();
	const [bridge, setBridge] = useState<MainCloseBehaviorBridge | null>(null);
	const [state, setState] = useState<BehaviorState>(INITIAL_STATE);
	const versionRef = useRef(0);
	const savingRef = useRef(false);

	const load = useCallback(async (source: MainCloseBehaviorBridge, silent = false) => {
		if (savingRef.current) return;
		const token = ++versionRef.current;
		if (!silent) setState(prev => ({ ...INITIAL_STATE, value: prev.value }));
		try {
			const value = parseBehavior(await source.get());
			if (token !== versionRef.current) return;
			setState(prev => (silent && prev.error?.kind === "write" && prev.value === value
				? prev
				: { value, phase: "ready", error: null }));
		} catch {
			if (token !== versionRef.current) return;
			setState(prev => silent && prev.error?.kind === "write"
				? prev
				: { value: prev.value, phase: "ready", error: { kind: "read" } });
		}
	}, []);

	useEffect(() => {
		const detected = resolveBridge();
		setBridge(detected);
		if (!detected) return;
		void load(detected);
		const onFocus = () => { void load(detected, true); };
		const onVisibility = () => {
			if (document.visibilityState === "visible") onFocus();
		};
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			// Invalidate pending reads and writes, including Strict Mode remounts.
			versionRef.current++;
			savingRef.current = false;
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [load]);

	const save = useCallback(async (next: MainCloseBehavior) => {
		if (!bridge || savingRef.current) return;
		if (state.phase !== "ready" || state.value === null || next === state.value) return;
		const token = ++versionRef.current;
		savingRef.current = true;
		setState(prev => ({ value: prev.value, phase: "saving", error: null }));
		try {
			await bridge.set(next);
			if (token !== versionRef.current) return;
			savingRef.current = false;
			setState({ value: next, phase: "ready", error: null });
		} catch {
			if (token !== versionRef.current) return;
			savingRef.current = false;
			setState(prev => ({ value: prev.value, phase: "ready", error: { kind: "write", failedValue: next } }));
		}
	}, [bridge, state.phase, state.value]);

	if (!bridge) return null;

	const label = uiText("关闭主窗口时");
	const busy = state.phase === "loading" || state.phase === "saving";
	const controlsDisabled = busy || state.value === null;
	const options: readonly { value: MainCloseBehavior; label: string }[] = [
		{ value: "ask", label: uiText("每次询问") },
		{ value: "exit", label: uiText("彻底退出") },
		{ value: "tray", label: uiText("最小化到托盘") },
	];

	return (
		<SettingsRow
			testid="row-main-close-behavior"
			label={<span className="dsh-setting-label"><AppWindow size={17} aria-hidden />{label}</span>}
			hint={
				<>
					<span className="block">{uiText("控制点击窗口关闭按钮后的行为。彻底退出会结束程序并可能中断正在执行的任务。")}</span>
					{state.phase === "loading" && (
						<span role="status" data-testid="main-close-behavior-status" className="mt-1 block">
							{uiText("正在读取关闭行为设置…")}
						</span>
					)}
					{state.phase === "saving" && (
						<span role="status" data-testid="main-close-behavior-status" className="mt-1 block">
							{uiText("正在保存…")}
						</span>
					)}
					{state.error && (
						<span className="mt-2 flex flex-wrap items-center gap-2">
							<span role="alert" data-testid="main-close-behavior-error" className="text-destructive">
								{state.error.kind === "read"
									? uiText("未能读取关闭行为设置，请重试。")
									: uiText("未能保存，请重试。")}
							</span>
							<button
								type="button"
								data-testid="main-close-behavior-retry"
								className="dsh-button"
								onClick={() => {
									if (state.error?.kind === "write") void save(state.error.failedValue);
									else void load(bridge);
								}}
							>
								{state.error.kind === "write" ? uiText("重试") : uiText("重新读取设置")}
							</button>
						</span>
					)}
				</>
			}
		>
			<div aria-busy={busy || undefined}>
				<SettingsSegmentedControl<MainCloseBehavior | "">
					label={label}
					testidPrefix="main-close-behavior"
					options={options}
					value={state.value ?? ""}
					disabled={controlsDisabled}
					onChange={next => {
						if (next !== "") void save(next);
					}}
				/>
			</div>
		</SettingsRow>
	);
}
