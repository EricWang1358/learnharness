let activeId;
let sentTool = false;

process.on("message", message => {
	if (!message || typeof message !== "object") return;
	if (message.type === "managed-agent") {
		activeId = message.id;
		process.send?.({
			type: "managed-event",
			id: activeId,
			checkpoint: 1,
			event: {
				kind: "assistant",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "sideEffect", arguments: {} }],
					api: "fixture",
					provider: "classroom",
					model: "tutor",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
			},
		});
	}
	if (message.type === "managed-committed" && message.id === activeId && !sentTool) {
		sentTool = true;
		process.send?.({
			type: "managed-event",
			id: activeId,
			event: { kind: "tool-start", callId: "call-1", name: "sideEffect", input: {} },
		});
	}
	if (message.type === "managed-tool-result") {
		process.send?.({
			type: "managed-done",
			id: activeId,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		});
	}
});

process.once("disconnect", () => process.exit(0));
