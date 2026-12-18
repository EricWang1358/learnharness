/** The return button follows the live lock, not just proximity to the bottom. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Conversation, ConversationScrollButton, type ConversationProps } from "../components/ai-elements/conversation.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

type Instance = NonNullable<ConversationProps["instance"]>;

function fixture({ atBottom, following, escaped }: { atBottom: boolean; following: boolean; escaped: boolean }): Instance {
	const ref = () => Object.assign((_element: HTMLElement | null) => {}, { current: null });
	return {
		isAtBottom: atBottom,
		isNearBottom: atBottom,
		escapedFromLock: escaped,
		scrollRef: ref(),
		contentRef: ref(),
		scrollToBottom: () => true,
		stopScroll: () => {},
		state: { isAtBottom: following } as Instance["state"],
	};
}

const markup = (instance: Instance, language: "en" | "zh") => renderToStaticMarkup(
	<LanguageProvider initial={language}>
		<Conversation instance={instance}>
			<ConversationScrollButton />
		</Conversation>
	</LanguageProvider>,
);

it("the icon-only return control is localized when the reader is away from the bottom", () => {
	const pausedAway = fixture({ atBottom: false, following: false, escaped: true });
	assert.match(markup(pausedAway, "en"), /<button[^>]*aria-label="Scroll to bottom"/);
	assert.match(markup(pausedAway, "zh"), /<button[^>]*aria-label="回到最新消息"/);
});

it("shows the return control while following is paused even within the near-bottom zone", () => {
	const pausedNear = fixture({ atBottom: true, following: false, escaped: true });
	assert.match(markup(pausedNear, "en"), /<button[^>]*aria-label="Scroll to bottom"/);
});

it("keeps the return control hidden after following resumes even if escaped is still true", () => {
	const resumed = fixture({ atBottom: true, following: true, escaped: true });
	assert.doesNotMatch(markup(resumed, "en"), /aria-label="Scroll to bottom"/);
});

it("updates on each follow-state change with a stable near-bottom context and keeps existing focus", async () => {
	const instance = fixture({ atBottom: true, following: true, escaped: true });
	let requests = 0;
	instance.scrollToBottom = () => {
		requests++;
		instance.state.isAtBottom = true;
		return true;
	};
	// Same child and library-context inputs on every render, just like the
	// next small upward movement after the programmatic scroll relocks.
	const controls = <>
		<input aria-label="Existing focus" data-testid="reading-field" />
		<ConversationScrollButton data-testid="return-latest" />
	</>;
	const tree = () => <Conversation instance={instance}>{controls}</Conversation>;
	const f = await mountPluginChrome({ activate() {} }, tree());
	const button = () => f.document.querySelector<HTMLElement>('[data-testid="return-latest"]');
	try {
		const input = f.document.querySelector<HTMLElement>('[data-testid="reading-field"]');
		assert.ok(input);
		await act(async () => { input.focus(); });
		assert.equal(button(), null);
		instance.state.isAtBottom = false;
		await f.render(tree());
		assert.ok(button(), "a short pause needs an explicit return control");
		assert.equal(f.document.activeElement, input);
		assert.equal(requests, 0, "rendering the affordance does not resume following");

		// Passive re-follow (e.g. scrolling back down) must not move focus.
		instance.state.isAtBottom = true;
		await f.render(tree());
		assert.equal(button(), null);
		assert.equal(f.document.activeElement, input);
		assert.equal(requests, 0);

		instance.state.isAtBottom = false;
		await f.render(tree());
		const action = button();
		assert.ok(action, "the next pause is visible even with unchanged escaped/proximity flags");
		await f.click(action);
		assert.equal(requests, 1);
		await f.render(tree());
		assert.equal(button(), null);
	} finally {
		await f.close();
	}
});
