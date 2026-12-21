import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { AgyHost, type AgyTransportOptions } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { AssistantMessage, Message, Tool } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { PromptResponse, SessionNotification } from "@oh-my-pi/pi-utils/acp";

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user: Message = { role: "user", content: "Read a file.", timestamp: 0 };
const bill: PromptResponse = { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 } };

let now = 0;
function fakeClock() {
	now = 0;
	return spyOn(performance, "now").mockImplementation(() => now);
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0)) await dispose();
});

async function fixture() {
	const clock = fakeClock();
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-timing-"));
	const sessionId = crypto.randomUUID();
	const cancelled = Promise.withResolvers<void>();
	let expire: (() => void) | undefined;
	let options: AgyTransportOptions;
	let nextPrompt = Promise.withResolvers<PromiseWithResolvers<PromptResponse>>();
	const exited = Promise.withResolvers<number>();
	const host = new AgyHost({
		holdLimitMs: 20,
		schedule: (delay, callback) => {
			if (delay === 20) expire = callback;
			return {
				cancel: () => {
					if (expire === callback) expire = undefined;
				},
			};
		},
		startTransport: async input => {
			options = input;
			return {
				connection: {
					signal: input.signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => ({ sessionId }),
					loadSession: async () => ({}),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					cancel: async () => cancelled.resolve(),
					prompt: () => {
						const response = Promise.withResolvers<PromptResponse>();
						nextPrompt.resolve(response);
						return response.promise;
					},
				},
				exited: exited.promise,
				close: () => exited.resolve(0),
			};
		},
	});
	cleanup.push(async () => {
		clock.mockRestore();
		try {
			await host.dispose();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	const update = (update: SessionNotification["update"]) => options.onUpdate({ sessionId, update });
	return {
		cancelled: cancelled.promise,
		expire: () => {
			if (!expire) throw new Error("Expected a pending tool deadline");
			expire();
		},
		async prompt(done: Promise<void>) {
			const response = await Promise.race([
				nextPrompt.promise,
				done.then(() => {
					throw new Error("Step finished without prompting");
				}),
			]);
			nextPrompt = Promise.withResolvers<PromiseWithResolvers<PromptResponse>>();
			return response;
		},
		step(messages: Message[]) {
			const writer = new StepWriter(model, new AssistantMessageEventStream());
			return { output: writer.output, done: host.step(model, { messages, tools }, { geminiDir: dir }, writer) };
		},
		text: (text: string, thinking = false) =>
			update({
				sessionUpdate: thinking ? "agent_thought_chunk" : "agent_message_chunk",
				content: { type: "text", text },
			}),
		read() {
			update({
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: "mcp_ide-tools_read",
				status: "in_progress",
			});
			return options.onCall("read", { path: "a.txt" }, sessionId);
		},
	};
}

function result(message: AssistantMessage): Message {
	const call = message.content.find(block => block.type === "toolCall");
	if (!call) throw new Error("Expected a tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: "File contents" }],
		isError: false,
		timestamp: 0,
	};
}

it("reports TTFT for each step and excludes parked time from the final bill", async () => {
	const fake = await fixture();
	const first = fake.step([user]);
	const prompt = await fake.prompt(first.done);
	now = 500;
	fake.text("Working.", true);
	now = 1_500;
	const firstRead = fake.read();
	await first.done;
	expect(first.output.ttft).toBe(500);
	expect(first.output.duration).toBeUndefined();
	const payload = first.output.providerPayload;
	const usageGroup = payload?.type === "antigravityCli" ? payload.usageGroup : undefined;
	expect(usageGroup).toBeDefined();

	now += 10_000;
	const history = [user, first.output, result(first.output)];
	const second = fake.step(history);
	expect((await firstRead).isError).toBe(false);
	now += 2_000;
	const secondRead = fake.read();
	await second.done;
	expect(second.output.ttft).toBe(2_000);
	expect(second.output.duration).toBeUndefined();
	expect(second.output.providerPayload).toMatchObject({ usageGroup });

	now += 20_000;
	const final = fake.step([...history, second.output, result(second.output)]);
	await secondRead;
	now += 750;
	fake.text("Finished.");
	now += 2_250;
	prompt.resolve(bill);
	await final.done;
	expect(final.output.ttft).toBe(750);
	expect(final.output.duration).toBe(6_500);
	expect(final.output.usage.output).toBe(7);
	expect(final.output.providerPayload).toMatchObject({ usageGroup });
});

it("starts a new duration when a parked turn is cancelled before the tool result", async () => {
	const fake = await fixture();
	const first = fake.step([user]);
	const prompt = await fake.prompt(first.done);
	now = 500;
	const read = fake.read();
	await first.done;
	fake.expire();
	await fake.cancelled;
	prompt.resolve({ stopReason: "cancelled" });
	expect((await read).isError).toBe(true);

	now += 10_000;
	const second = fake.step([user, first.output, result(first.output)]);
	const resumed = await fake.prompt(second.done);
	now += 1_500;
	fake.text("Finished.");
	resumed.resolve(bill);
	await second.done;
	expect(second.output.duration).toBe(1_500);
	const payload = second.output.providerPayload;
	expect(payload?.type === "antigravityCli" ? payload.usageGroup : undefined).toBeUndefined();
});

it("reports elapsed time without inventing TTFT on a pre-token failure", () => {
	const clock = fakeClock();
	try {
		const writer = new StepWriter(model, new AssistantMessageEventStream());
		now = 1_500;
		writer.fail({ stopReason: "error", message: "connection closed", status: 500, id: 500, modelScoped: false });
		expect(writer.output.duration).toBe(1_500);
		expect(writer.output.ttft).toBeUndefined();
	} finally {
		clock.mockRestore();
	}
});
