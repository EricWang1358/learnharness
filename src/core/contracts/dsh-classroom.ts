/** Private Node IPC. Only serializable data crosses the application/runtime boundary. */
export interface LessonSpec {
	sessionId: string;
	instructions: string;
	model: { provider: string; model: string; reasoningEffort?: string };
}

export interface Question {
	owner: { id: string; timestamp: number; provider: string; model: string };
	seq: number;
	callId: string;
	name: string;
	input: unknown;
}

export interface LessonPrompt {
	text: string;
	images?: readonly { type: "image"; data: string; mimeType: string }[];
}

export interface Answer {
	seq: number;
	text: string;
}

export type StreamUpdate =
	| { type: "start"; attempt: string }
	| { type: "text"; attempt: string; text: string }
	| { type: "end"; attempt: string; committed: boolean };

export interface LessonResult {
	text: string;
	questions: Question[];
}

export type Command =
	| { type: "open"; lesson: LessonSpec; resume: boolean; tools: {
		name: string; description: string; parameters: Record<string, unknown>;
	}[] }
	| { type: "prompt"; sessionId: string; input: LessonPrompt }
	| { type: "answer"; sessionId: string; answers: readonly Answer[] }
	| { type: "cancel" | "release"; sessionId: string };

export type FromApplication = { id: number } & (Command
	| { type: "tool-result"; text: string; waitForAnswer: boolean }
	| { type: "tool-error"; error: string });

export type FromHost = { id: number } & (
	| { type: "result"; result: LessonResult }
	| { type: "error"; error: string }
	| { type: "stream"; event: StreamUpdate }
	| { type: "execute"; sessionId: string; name: string; callId: string; input: unknown }
	| { type: "abort" }
);
