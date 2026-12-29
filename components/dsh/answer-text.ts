import { useLayoutEffect, useRef, useState, type ChangeEvent, type CompositionEvent } from "react";

// An IME candidate belongs to its editor. Neither local draft storage nor
// another classroom should see it until the learner commits the text.
export function useAnswerText(value: string, commit: (text: string) => void, hold?: () => () => void) {
	const [preview, show] = useState<string>();
	const editing = useRef<{ before: string; finish?: () => void } | undefined>(undefined);
	useLayoutEffect(() => {
		// The local sync capability can finish loading during composition.
		// Transfer the pause without clearing the editor's preedit text.
		if (editing.current) editing.current.finish = hold?.();
		return () => { editing.current?.finish?.(); };
	}, [hold]);
	function composing(text: string) {
		editing.current ??= { before: value, finish: hold?.() };
		show(text);
	}
	return {
		value: preview ?? value,
		onCompositionStart(event: CompositionEvent<HTMLTextAreaElement>) {
			composing(event.currentTarget.value);
		},
		onChange(event: ChangeEvent<HTMLTextAreaElement>) {
			const next = event.currentTarget.value;
			if (editing.current || (event.nativeEvent as InputEvent).isComposing) composing(next);
			else if (next !== value) commit(next);
		},
		onCompositionEnd(event: CompositionEvent<HTMLTextAreaElement>) {
			const session = editing.current;
			if (!session) return;
			editing.current = undefined;
			show(undefined);
			session.finish?.();
			const next = event.currentTarget.value;
			if (next !== session.before) commit(next);
		},
	};
}
