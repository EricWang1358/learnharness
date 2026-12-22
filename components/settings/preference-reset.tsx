"use client";

import { useEffect, useState } from "react";
import { Undo2 } from "lucide-react";
import { useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";

/** Undo retains only the fields in this group, and only while this page is
 *  mounted. Changing a field after a reset supersedes that undo. */
export function PreferenceReset<T extends object>({ value, change, disabled, name, testId, title, page }: {
	value?: T;
	change: (next?: T) => Promise<boolean>;
	disabled?: boolean;
	name: string;
	testId: string;
	title?: string;
	page?: boolean;
}) {
	const t = useUiText();
	const [previous, setPrevious] = useState<T>();
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const configured = !!value && Object.keys(value).length > 0;
	useEffect(() => {
		if (configured) setPrevious(undefined);
		setFailed(false);
	}, [configured]);
	const undo = !configured && previous;
	const label = undo ? t("撤销恢复") : page ? t("恢复本页默认") : t("恢复默认");
	async function apply() {
		if (pending || disabled || (!configured && !undo)) return;
		setPending(true);
		setFailed(false);
		try {
			if (await change(undo || undefined)) setPrevious(undo ? undefined : value);
			else setFailed(true);
		} catch { setFailed(true); }
		finally { setPending(false); }
	}
	const hintLabel = undo ? t("在离开本页前恢复刚才的设置。") : title;
	const button = <button type="button" className="dsh-button" disabled={!pending && (disabled || (!configured && !undo))}
		aria-disabled={pending || undefined}
		data-testid={testId}
		aria-label={name + " · " + label} aria-busy={pending} onClick={() => void apply()}>
		{undo && <Undo2 size={14} aria-hidden />}{label}
	</button>;
	return <span className="ds-reset-action ml-auto">
		{hintLabel ? <Hint label={hintLabel}>{button}</Hint> : button}
		{failed && <small role="alert">{t("未能保存，请重试。")}</small>}
	</span>;
}
