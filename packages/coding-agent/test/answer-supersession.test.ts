import { describe, expect, it } from "bun:test";
import { createCustomMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { supersededAnswerEntryIds, type TranscriptEntryLike } from "../src/session/transcript/transcript-entry";

const usage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function answer(id: string, overrides: Partial<AssistantMessage> = {}): TranscriptEntryLike {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: `${id} answer` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-test",
			usage,
			stopReason: "stop",
			timestamp: 1,
			...overrides,
		},
	};
}

function user(): TranscriptEntryLike {
	return {
		type: "message",
		id: "user",
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "user", content: "question", timestamp: 1 },
	};
}

function path(): TranscriptEntryLike[] {
	return [user(), answer("draft"), answer("replacement", { supersedesEntryId: "draft" })];
}

describe("supersededAnswerEntryIds", () => {
	it("resolves entry IDs despite identical timestamps", () => {
		expect([...supersededAnswerEntryIds(path())]).toEqual(["draft"]);
	});

	it("keeps chains of valid replacements in the same run", () => {
		expect([...supersededAnswerEntryIds([...path(), answer("third", { supersedesEntryId: "replacement" })])]).toEqual(
			["draft", "replacement"],
		);
	});

	it.each([
		["unknown", "missing"],
		["self", "replacement"],
		["malformed", 42 as unknown as string],
	])("ignores %s references", (_name, target) => {
		expect(
			supersededAnswerEntryIds([answer("draft"), answer("replacement", { supersedesEntryId: target })]).size,
		).toBe(0);
	});

	it("ignores forward references", () => {
		expect(
			supersededAnswerEntryIds([answer("draft", { supersedesEntryId: "replacement" }), answer("replacement")]).size,
		).toBe(0);
	});

	it("ignores a pruned target instead of looking elsewhere", () => {
		expect(supersededAnswerEntryIds([user(), path()[2]!]).size).toBe(0);
	});

	it("does not resolve targets on another branch", () => {
		const sibling = [user(), answer("sibling", { supersedesEntryId: "draft" })];
		expect(supersededAnswerEntryIds(sibling).size).toBe(0);
	});

	it.each(["error", "aborted", "length", "toolUse"] as const)("rejects a %s replacement", stopReason => {
		expect(
			supersededAnswerEntryIds([answer("draft"), answer("replacement", { stopReason, supersedesEntryId: "draft" })])
				.size,
		).toBe(0);
	});

	it.each(["error", "aborted", "length", "toolUse"] as const)("rejects a %s target", stopReason => {
		expect(
			supersededAnswerEntryIds([
				answer("draft", { stopReason }),
				answer("replacement", { supersedesEntryId: "draft" }),
			]).size,
		).toBe(0);
	});

	const invalidContents: Array<[string, AssistantMessage["content"]]> = [
		["empty", []],
		["blank", [{ type: "text", text: " \n\t " }]],
		["thinking-only", [{ type: "thinking", thinking: "considering" }]],
		["image-only", [{ type: "image", data: "AA==", mimeType: "image/png" }]],
		[
			"tool call",
			[
				{ type: "text", text: "draft" },
				{ type: "toolCall", id: "call", name: "read", arguments: {} },
			],
		],
	];
	it.each(invalidContents)("rejects %s replacements", (_name, content) => {
		expect(
			supersededAnswerEntryIds([answer("draft"), answer("replacement", { content, supersedesEntryId: "draft" })])
				.size,
		).toBe(0);
	});
	it.each(invalidContents)("rejects %s targets", (_name, content) => {
		expect(
			supersededAnswerEntryIds([answer("draft", { content }), answer("replacement", { supersedesEntryId: "draft" })])
				.size,
		).toBe(0);
	});

	it("accepts text accompanied by thinking, redacted thinking and images", () => {
		const content: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "considering" },
			{ type: "redactedThinking", data: "opaque" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
			{ type: "text", text: "answer" },
		];
		expect([
			...supersededAnswerEntryIds([
				answer("draft", { content }),
				answer("replacement", { content, supersedesEntryId: "draft" }),
			]),
		]).toEqual(["draft"]);
	});

	it.each([
		["user", user()],
		[
			"custom message",
			{
				type: "message",
				id: "skill",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				message: createCustomMessage(
					"skill-prompt",
					"new question",
					true,
					undefined,
					"2026-01-01T00:00:00Z",
					"user",
				),
			},
		],
		[
			"persisted custom message",
			{
				type: "custom_message",
				id: "collab",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				customType: "collab-prompt",
				content: "new question",
				display: true,
				attribution: "user",
			},
		],
	] satisfies Array<[string, TranscriptEntryLike]>)("resets the run on %s requests", (_name, request) => {
		expect(
			supersededAnswerEntryIds([answer("draft"), request, answer("replacement", { supersedesEntryId: "draft" })])
				.size,
		).toBe(0);
	});

	it("does not treat advisor messages as new user requests", () => {
		const note: TranscriptEntryLike = {
			type: "custom_message",
			id: "advisor",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			customType: "advisor",
			content: "review",
			display: true,
			attribution: "agent",
		};
		expect([
			...supersededAnswerEntryIds([answer("draft"), note, answer("replacement", { supersedesEntryId: "draft" })]),
		]).toEqual(["draft"]);
	});
});
