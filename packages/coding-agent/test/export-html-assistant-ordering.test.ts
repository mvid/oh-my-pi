import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as vm from "node:vm";
import { type Document, Element } from "@oh-my-pi/pi-utils/dom";
import type { SessionEntry } from "../src/session/session-entries";
import type { SubSession } from "../src/session/sub-sessions";
import { supersededAnswerEntryIds, type TranscriptEntryLike } from "../src/session/transcript/transcript-entry";
import { messageEntry, type RenderedViewer, renderExportViewer } from "./helpers/codingagen-18";

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
let lastScrolledId: string | null = null;

beforeEach(() => {
	lastScrolledId = null;
	Object.defineProperty(Element.prototype, "scrollIntoView", {
		value(this: Element) {
			lastScrolledId = this.id || null;
		},
		configurable: true,
	});
});

afterEach(() => {
	if (originalScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
	else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

interface AssistantBlock {
	type: "text" | "thinking" | "image" | "toolCall";
	text?: string;
	thinking?: string;
	mimeType?: string;
	data?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

const text = (text: string): AssistantBlock => ({ type: "text", text });
const call = (id: string, name: string, args: Record<string, unknown>): AssistantBlock => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

/** Renders one assistant message; tool results chain after it (newest last, or reversed) when requested. */
function renderAssistant(
	content: AssistantBlock[],
	{
		stopReason = "stop",
		results = false,
		reversed = false,
	}: { stopReason?: string; results?: boolean; reversed?: boolean } = {},
): RenderedViewer {
	const calls = content.filter(block => block.type === "toolCall");
	const resultId = (index: number) => `result-${calls[index]!.id}`;
	const resultEntries = calls.map((block, index) => {
		const parentIndex = reversed ? index + 1 : index - 1;
		const parentId = parentIndex < 0 || parentIndex >= calls.length ? "assistant-1" : resultId(parentIndex);
		const message = {
			role: "toolResult",
			toolCallId: block.id,
			toolName: block.name,
			content: [{ type: "text", text: `${block.name} result` }],
			isError: false,
		};
		return messageEntry(resultId(index), parentId, message, index + 2);
	});
	const assistant = messageEntry("assistant-1", null, { role: "assistant", content, stopReason }, 1);
	if (!results) return renderExportViewer([assistant], "assistant-1", { immediateTimers: true });
	return renderExportViewer([assistant, ...resultEntries], resultId(reversed ? 0 : calls.length - 1), {
		immediateTimers: true,
	});
}

function toolName(element: Element, context: vm.Context): string {
	const key = element.getAttribute("data-key")!;
	const payload = vm.runInContext(`globalThis.__OMP_TOOL_VIEW_DATA.get(${JSON.stringify(key)})`, context) as {
		name: string;
	};
	return payload.name;
}

function renderedBlockOrder({ document, context }: RenderedViewer): string[] {
	const order: string[] = [];
	for (const child of Array.from(document.querySelector(".assistant-message")!.children)) {
		if (child.classList.contains("assistant-text") || child.classList.contains("error-text")) {
			order.push(child.textContent?.trim() ?? "");
		} else if (child.classList.contains("thinking-block")) {
			order.push(child.querySelector(".thinking-text")?.textContent?.trim() ?? "");
		} else if (child.classList.contains("message-images")) {
			order.push("image");
		} else if (child.tagName.toLowerCase() === "omp-tool-view") {
			order.push(toolName(child, context));
		}
	}
	return order;
}

const sidebar = ({ document }: RenderedViewer) =>
	Array.from(document.querySelectorAll("#tree-container .tree-content")).map(node => node.textContent?.trim() ?? "");
const rows = ({ document }: RenderedViewer) => Array.from(document.querySelectorAll("#tree-container .tree-node"));
const inPath = (rendered: RenderedViewer) => rows(rendered).map(row => row.classList.contains("in-path"));
const treeStatus = ({ document }: RenderedViewer) => document.getElementById("tree-status")?.textContent;

const INTERLEAVED: AssistantBlock[] = [
	text("before-read"),
	call("tool-1", "read", { path: "README.md" }),
	text("between-tools"),
	call("tool-2", "task", { agent: "ExploreCompletion", prompt: "Inspect completion handling" }),
	{ type: "thinking", thinking: "thinking-after-task" },
	{ type: "image", mimeType: "image/png", data: "aa" },
	text("final-answer"),
];

describe("HTML export assistant content ordering", () => {
	test("switches nested transcripts without leaking entries or cached cards with the same IDs", () => {
		const transcript = (label: string) =>
			[
				messageEntry("shared-entry", null, { role: "user", content: label }, 1),
				messageEntry(
					"answer",
					"shared-entry",
					{
						role: "assistant",
						content: [{ type: "text", text: `${label} response` }],
						model: "test-model",
						provider: "test",
						api: "openai-completions",
						stopReason: "stop",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
					2,
				),
			] as SessionEntry[];
		const sub = (key: string, parent: string | null): SubSession => ({
			agentId: key.split("/").at(-1)!,
			parent,
			header: null,
			entries: transcript(key),
			leafId: "answer",
			aborted: false,
			malformedRecords: 0,
		});
		const rendered = renderExportViewer(transcript("Main"), "answer", {
			subSessions: { Alpha: sub("Alpha", null), "Alpha/Child": sub("Alpha/Child", "Alpha") },
			immediateTimers: true,
		});
		const { document } = rendered;
		for (const [key, label] of [
			["Alpha", "Alpha"],
			["Alpha/Child", "Alpha/Child"],
			["", "Main"],
		]) {
			document.querySelector(`.session-link[data-session="${key}"]`)!.click();
			expect(document.querySelector("#messages .assistant-text")?.textContent?.trim()).toBe(`${label} response`);
			expect(sidebar(rendered)).toEqual([`user: ${label}`, `assistant: ${label} response`]);
			expect(document.querySelector('.session-link[aria-current="page"]')?.getAttribute("data-session")).toBe(key);
			rows(rendered)[0]!.click();
			expect(lastScrolledId).toBe("entry-shared-entry");
		}
	});

	test("preserves interleaved text, tool calls, thinking, images, and the terminal stop reason", () => {
		expect(renderedBlockOrder(renderAssistant(INTERLEAVED, { stopReason: "aborted" }))).toEqual([
			"before-read",
			"read",
			"between-tools",
			"task",
			"thinking-after-task",
			"image",
			"final-answer",
			"Aborted",
		]);
	});

	test("projects interleaved assistant blocks into pi-style sidebar timeline rows", () => {
		const rendered = renderAssistant(INTERLEAVED, { results: true });
		expect(sidebar(rendered)).toEqual([
			"assistant: before-read",
			"[read: README.md]",
			"assistant: between-tools",
			'[task: {"agent":"ExploreCompletion","prompt":"I...]',
			"assistant: final-answer",
		]);
		expect(treeStatus(rendered)).toBe("5 / 5 rows");
		rows(rendered)[2]!.click();
		expect(inPath(rendered)).toEqual([true, true, true, false, false]);
		for (const [i, block] of [0, 1, 2, 3, 6].entries()) {
			rows(rendered)[i]!.click();
			expect(lastScrolledId).toBe(`entry-assistant-1-block-${block}`);
		}
	});

	test("collapses projected sidebar assistant text the same way as other tree rows", () => {
		const rendered = renderAssistant(
			[text("first\nline"), call("tool-1", "read", { path: "one.ts" }), text("after")],
			{
				results: true,
			},
		);
		expect(sidebar(rendered)[0]).toBe("assistant: first line");
	});

	test("clicking a pi-style tool result row locates its assistant tool card", () => {
		const rendered = renderAssistant([text("before-tool"), call("tool-1", "read", { path: "one.ts" })], {
			results: true,
		});
		expect(rows(rendered)).toHaveLength(2);
		rows(rendered)[1]!.click();
		expect(lastScrolledId).toBe("entry-assistant-1-block-1");
		expect(
			rendered.document.getElementById("entry-assistant-1-block-1")?.classList.contains("highlight"),
		).toBeFalse();
	});

	test("keeps a pending tool call in the projected sidebar without a tool result", () => {
		const rendered = renderAssistant([
			text("before-tool"),
			call("tool-1", "read", { path: "pending.ts" }),
			text("after-tool"),
		]);
		expect(sidebar(rendered)).toEqual(["assistant: before-tool", "[read: pending.ts]", "assistant: after-tool"]);
		expect(treeStatus(rendered)).toBe("3 / 3 rows");
		rows(rendered)[1]!.click();
		expect(lastScrolledId).toBe("entry-assistant-1-block-1");
	});

	test("hides projected tool calls when the No-tools filter is active", () => {
		const rendered = renderAssistant(
			[text("before-tool"), call("tool-1", "read", { path: "hidden.ts" }), text("after-tool")],
			{
				results: true,
			},
		);
		rendered.document.querySelector('.filter-btn[data-filter="no-tools"]')!.click();
		expect(sidebar(rendered)).toEqual(["assistant: before-tool", "assistant: after-tool"]);
		expect(treeStatus(rendered)).toBe("2 / 3 rows");
	});

	test("uses projected timeline order when tool result ancestry is reversed", () => {
		const rendered = renderAssistant(
			[
				text("before-read"),
				call("tool-1", "read", { path: "one.ts" }),
				text("after-read"),
				call("tool-2", "custom_tool", { op: "jobs" }),
				text("after-custom"),
			],
			{ results: true, reversed: true },
		);
		rows(rendered)[1]!.click();
		expect(sidebar(rendered)).toEqual([
			"assistant: before-read",
			"[read: one.ts]",
			"assistant: after-read",
			'[custom_tool: {"op":"jobs"}]',
			"assistant: after-custom",
		]);
		expect(inPath(rendered)).toEqual([true, true, false, false, false]);
	});

	test("rebuilds cached sidebar rows when navigation reprioritizes a sibling branch", () => {
		const rendered = renderExportViewer(
			[
				messageEntry(
					"root",
					null,
					{ role: "assistant", content: [{ type: "text", text: "root" }], stopReason: "stop" },
					1,
				),
				messageEntry("branch-a", "root", { role: "user", content: "branch-a" }, 2),
				messageEntry("branch-b", "root", { role: "user", content: "branch-b" }, 3),
			],
			"branch-a",
			{ immediateTimers: true },
		);
		expect(sidebar(rendered)).toEqual(["assistant: root", "user: branch-a", "user: branch-b"]);
		rows(rendered)[2]!.click();
		expect(sidebar(rendered)).toEqual(["assistant: root", "user: branch-b", "user: branch-a"]);
		expect(inPath(rendered)).toEqual([true, true, false]);
	});
});

function answerEntry(
	id: string,
	parentId: string | null,
	supersedesEntryId?: unknown,
	message: Record<string, unknown> = {},
) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:01.000Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: id }],
			stopReason: "stop",
			timestamp: 1,
			supersedesEntryId,
			...message,
		},
	};
}

function collapsedAnswerIds(document: Document): string[] {
	return Array.from(document.querySelectorAll("details.superseded-answer > .assistant-message")).map(node =>
		node.id.replace(/^entry-/, ""),
	);
}

describe("HTML export answer supersession", () => {
	const draft = answerEntry("draft", null);
	const replacement = answerEntry("replacement", "draft", "draft");
	const fixtures: { name: string; entries: unknown[]; expected: string[] }[] = [
		{ name: "same-run answers with duplicate timestamps", entries: [draft, replacement], expected: ["draft"] },
		{
			name: "thinking, redacted thinking and images accompany terminal text",
			entries: [
				answerEntry("draft", null, undefined, {
					content: [
						{ type: "text", text: "draft" },
						{ type: "thinking", thinking: "reasoning" },
						{ type: "redactedThinking", data: "opaque" },
						{ type: "image", mimeType: "image/png", data: "aa" },
					],
				}),
				answerEntry("replacement", "draft", "draft", {
					content: [
						{ type: "thinking", thinking: "review" },
						{ type: "text", text: "replacement" },
					],
				}),
			],
			expected: ["draft"],
		},
		{ name: "unknown target", entries: [draft, answerEntry("replacement", "draft", "missing")], expected: [] },
		{ name: "non-string target", entries: [draft, answerEntry("replacement", "draft", 1)], expected: [] },
		{ name: "self reference", entries: [draft, answerEntry("replacement", "draft", "replacement")], expected: [] },
		{
			name: "forward reference",
			entries: [answerEntry("replacement", null, "draft"), answerEntry("draft", "replacement")],
			expected: [],
		},
		{
			name: "pruned target",
			entries: [answerEntry("replacement", "pruned-draft", "pruned-draft")],
			expected: [],
		},
		{
			name: "replacement chains retain both superseded targets",
			entries: [draft, replacement, answerEntry("last", "replacement", "replacement")],
			expected: ["draft", "replacement"],
		},
		{
			name: "real user input starts another run",
			entries: [
				draft,
				{
					type: "message",
					id: "request",
					parentId: "draft",
					timestamp: draft.timestamp,
					message: { role: "user", content: "new request", timestamp: 1 },
				},
				answerEntry("replacement", "request", "draft"),
			],
			expected: [],
		},
	];
	for (const stopReason of ["error", "aborted", "length", "toolUse"]) {
		fixtures.push(
			{
				name: `${stopReason} replacement`,
				entries: [draft, answerEntry("replacement", "draft", "draft", { stopReason })],
				expected: [],
			},
			{
				name: `${stopReason} target`,
				entries: [answerEntry("draft", null, undefined, { stopReason }), replacement],
				expected: [],
			},
		);
	}
	for (const [name, content] of [
		["empty", []],
		["whitespace", [{ type: "text", text: " \n\t " }]],
		["reasoning-only", [{ type: "thinking", thinking: "reasoning" }]],
		["image-only", [{ type: "image", mimeType: "image/png", data: "aa" }]],
		[
			"tool-calling",
			[
				{ type: "text", text: "text" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.ts" } },
			],
		],
	] as const) {
		fixtures.push(
			{
				name: `${name} replacement`,
				entries: [draft, answerEntry("replacement", "draft", "draft", { content })],
				expected: [],
			},
			{
				name: `${name} target`,
				entries: [answerEntry("draft", null, undefined, { content }), replacement],
				expected: [],
			},
		);
	}
	for (const customType of ["skill-prompt", "collab-prompt", "advisor"]) {
		for (const attribution of ["user", "agent"]) {
			for (const type of ["message", "custom_message"]) {
				fixtures.push({
					name: `${type} ${attribution} ${customType} request boundary`,
					entries: [
						draft,
						{
							type,
							id: "request",
							parentId: "draft",
							timestamp: draft.timestamp,
							...(type === "message"
								? { message: { role: "custom", customType, attribution, content: "request" } }
								: { customType, attribution, content: "request", display: false }),
						},
						answerEntry("replacement", "request", "draft"),
					],
					expected: attribution === "user" && customType !== "advisor" ? [] : ["draft"],
				});
			}
		}
	}
	fixtures.push({
		name: "malformed custom-message content is not a request boundary",
		entries: [
			draft,
			{
				type: "custom_message",
				id: "request",
				parentId: "draft",
				timestamp: draft.timestamp,
				customType: "skill-prompt",
				attribution: "user",
				content: null,
				display: false,
			},
			answerEntry("replacement", "request", "draft"),
		],
		expected: ["draft"],
	});

	test.each(fixtures)("$name matches the shared transcript resolver", ({ entries, expected }) => {
		const leaf = entries.at(-1) as { id: string };
		const rendered = renderExportViewer(entries, leaf.id);
		expect([...supersededAnswerEntryIds(entries as TranscriptEntryLike[])]).toEqual(expected);
		expect(collapsedAnswerIds(rendered.document)).toEqual(expected);
		for (const disclosure of Array.from(rendered.document.querySelectorAll("details.superseded-answer"))) {
			expect(disclosure.hasAttribute("open")).toBeFalse();
			expect(disclosure.querySelector("summary")?.textContent).toBe(
				"Earlier answer superseded after advisor review",
			);
		}
	});

	test("recomputes each branch without leaking cached disclosures or finding sibling targets", () => {
		const rendered = renderExportViewer(
			[draft, replacement, answerEntry("sibling", "draft"), answerEntry("other-root", null, "draft")],
			"replacement",
		);
		const select = (id: string) => {
			const row = rendered.document.querySelector(`#tree-container .tree-node[data-id="${id}"]`);
			if (!row) throw new Error(`Missing tree entry ${id}`);
			row.click();
		};
		expect(collapsedAnswerIds(rendered.document)).toEqual(["draft"]);
		for (const id of ["sibling", "draft", "other-root", "replacement", "sibling", "replacement"]) {
			select(id);
			expect(collapsedAnswerIds(rendered.document)).toEqual(id === "replacement" ? ["draft"] : []);
			expect(rendered.document.querySelector("details details")).toBeNull();
		}
	});

	test("deep links open the original before scrolling without losing its blocks or copy link", () => {
		const rendered = renderExportViewer(
			[
				answerEntry("draft", null, undefined, {
					content: [
						{ type: "text", text: "`<unsafe>` draft" },
						{ type: "thinking", thinking: "original reasoning" },
						{ type: "image", mimeType: "image/png", data: "aa" },
					],
				}),
				replacement,
			],
			"replacement",
			{ search: "?leafId=replacement&targetId=draft", immediateTimers: true },
		);
		const original = rendered.document.getElementById("entry-draft");
		expect(original?.closest("details")?.hasAttribute("open")).toBeTrue();
		expect(lastScrolledId).toBe("entry-draft");
		expect(original?.classList.contains("highlight")).toBeTrue();
		expect(original?.querySelector(".assistant-text")?.textContent).toContain("<unsafe> draft");
		expect(original?.querySelector("unsafe")).toBeNull();
		expect(original?.querySelector(".thinking-text")?.textContent).toBe("original reasoning");
		expect(original?.querySelector(".message-image")?.getAttribute("src")).toBe("data:image/png;base64,aa");
		expect(original?.querySelector(".copy-link-btn")?.getAttribute("data-entry-id")).toBe("draft");
	});

	test("includes every billed answer in the header totals", () => {
		const rendered = renderExportViewer(
			[
				answerEntry("draft", null, undefined, {
					usage: { input: 10, output: 20, cost: { input: 0.1, output: 0.2 } },
				}),
				answerEntry("replacement", "draft", "draft", {
					usage: { input: 30, output: 40, cost: { input: 0.3, output: 0.4 } },
				}),
			],
			"replacement",
		);
		const header = rendered.document.getElementById("header-container")?.textContent;
		expect(header).toContain("2 assistant");
		expect(header).toContain("↑40 ↓60");
		expect(header).toContain("$1.000");
		expect(rendered.document.querySelectorAll(".assistant-message")).toHaveLength(2);
	});

	test("resolves each embedded sub-session path without borrowing main or sibling targets", () => {
		const rendered = renderExportViewer(
			[
				answerEntry("task", null, undefined, {
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "task-call", name: "task", arguments: {} }],
				}),
			],
			"task",
			{
				subSessions: {
					Reviewed: {
						entries: [draft, replacement, answerEntry("sibling", "draft", "replacement")],
						leafId: "replacement",
					},
					Sibling: { entries: [draft, replacement, answerEntry("sibling", "draft")], leafId: "sibling" },
					Unrelated: { entries: [answerEntry("replacement", null, "draft")], leafId: "replacement" },
				},
			},
		);
		const tool = rendered.document.querySelector("omp-tool-view");
		const key = tool?.getAttribute("data-key");
		if (!key) throw new Error("Missing task tool payload");
		vm.runInContext(
			`globalThis.__OMP_TOOL_VIEW_DATA.get(${JSON.stringify(key)}).host.openAgent("Reviewed")`,
			rendered.context,
		);
		expect(collapsedAnswerIds(rendered.document)).toEqual(["draft"]);
		for (const agent of ["Sibling", "Unrelated", "Reviewed"]) {
			const link = rendered.document.querySelector(`.session-link[data-session=${JSON.stringify(agent)}]`);
			if (!link) throw new Error(`Missing session link ${agent}`);
			link.click();
			expect(collapsedAnswerIds(rendered.document)).toEqual(agent === "Reviewed" ? ["draft"] : []);
			if (agent === "Reviewed") {
				expect(rendered.document.querySelector("details > .assistant-message")?.id).toBe("entry-draft");
				expect(rendered.document.querySelector("details")?.hasAttribute("open")).toBeFalse();
			}
		}
	});
});
