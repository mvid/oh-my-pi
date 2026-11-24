import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { AgyConnection, AgyTransportOptions } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { streamMistralVibeCli, VibeHost } from "@oh-my-pi/pi-ai/providers/mistral-vibe-cli";
import { VibeConnection } from "@oh-my-pi/pi-ai/providers/mistral-vibe-cli/transport";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { $which } from "@oh-my-pi/pi-utils";
import type { PromptRequest, PromptResponse, SessionConfigOption, SessionUpdate } from "@oh-my-pi/pi-utils/acp";

const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
// Vibe session ids are not RFC 4122 (variant nibble 0), which AgyHost rejects as conversation ids.
const VIBE_ID = "2b44195d-1a63-79d0-0a26-ea9186949e9c";

function vibeModel(id: string, baseUrl: string, reasoning: boolean): Model<"vibe-acp"> {
	return buildModel({
		api: "vibe-acp",
		provider: "mistral-vibe-cli",
		id,
		name: "Test model",
		baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 100_000,
		reasoning,
		thinking: reasoning ? { mode: "effort", efforts: [Effort.High], defaultLevel: Effort.High } : undefined,
	});
}

function toolResult(message: AssistantMessage, text: string): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("Expected a tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

function textOf(message: AssistantMessage): string {
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

/** Emulates vibe-acp's side of the ACP session behind a real VibeConnection. */
class FakeVibe {
	readonly configurations: string[] = [];
	readonly prompts: PromptRequest[] = [];
	readonly turns: PromiseWithResolvers<PromptResponse>[] = [];
	readonly prompted = Promise.withResolvers<void>();
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	options!: AgyTransportOptions;
	connection!: VibeConnection;
	readonly inner: AgyConnection;

	constructor(modelId: string) {
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: modelId,
				options: [{ value: modelId, name: modelId }],
			},
			{
				id: "thinking",
				name: "Thinking",
				type: "select",
				currentValue: "off",
				options: [
					{ value: "off", name: "Off" },
					{ value: "high", name: "High" },
				],
			},
		];
		this.inner = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => ({ sessionId: VIBE_ID, configOptions }),
			loadSession: async () => {
				throw new Error("not persisted");
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async params => {
				this.configurations.push(`${params.sessionId}:${params.configId}:${params.value}`);
				return { configOptions };
			},
			prompt: request => {
				this.prompts.push(request);
				const turn = Promise.withResolvers<PromptResponse>();
				this.turns.push(turn);
				this.prompted.resolve();
				return turn.promise;
			},
			cancel: async () => {},
		};
	}

	update(update: SessionUpdate): void {
		this.options.onUpdate(this.connection.hostNotification({ sessionId: VIBE_ID, update }));
	}
}

async function runStep(host: VibeHost, model: Model, context: Context, reasoning?: string): Promise<AssistantMessage> {
	const writer = new StepWriter(model, new AssistantMessageEventStream());
	await host.step(model, context, { reasoning }, writer);
	return writer.output;
}

describe("VibeConnection behind the Antigravity CLI host", () => {
	it("runs a tool round trip through Vibe session ids, agent profiles and MCP tool titles", async () => {
		const home = await mkdtemp(path.join(tmpdir(), "vibe-connection-test-"));
		const model = vibeModel("mistral-vibe-cli-latest", "https://api.mistral.ai/v1", true);
		const fake = new FakeVibe(model.id);
		const host = new VibeHost(
			{ model },
			{
				startupTimeoutMs: 2_000,
				startTransport: async options => {
					fake.options = options;
					fake.connection = new VibeConnection(fake.inner, home);
					return {
						connection: fake.connection,
						exited: fake.exit.promise,
						close: () => {
							fake.abort.abort();
							fake.exit.resolve(0);
						},
					};
				},
			},
		);
		cleanup.push(async () => {
			await host.dispose();
			await rm(home, { recursive: true, force: true });
		});

		const messages = [user("read a.txt")];
		const context = { systemPrompt: ["SYSTEM TEXT"], messages, tools };
		const first = runStep(host, model, context, "high");
		await fake.prompted.promise;
		fake.update({
			sessionUpdate: "tool_call",
			toolCallId: "call_1",
			title: "omp_read",
			status: "in_progress",
			_meta: { tool_name: "omp_read" },
		});
		const output = fake.options.onCall("read", { path: "a.txt" }, undefined);
		const firstMessage = await first;
		expect(firstMessage.stopReason).toBe("toolUse");
		expect(firstMessage.content.find(block => block.type === "toolCall")).toMatchObject({
			name: "read",
			arguments: { path: "a.txt" },
		});

		expect(fake.prompts[0].sessionId).toBe(VIBE_ID);
		const mode = fake.configurations.find(entry => entry.startsWith(`${VIBE_ID}:mode:`))?.split(":")[2];
		expect(mode).toMatch(/^omp-[0-9a-f]{16}$/);
		expect(await Bun.file(path.join(home, "prompts", `${mode}.md`)).text()).toBe("SYSTEM TEXT");
		expect(await Bun.file(path.join(home, "agents", `${mode}.toml`)).text()).toContain('enabled_tools = ["omp_*"]');
		expect(fake.configurations).toContain(`${VIBE_ID}:thinking:high`);

		const second = runStep(
			host,
			model,
			{ ...context, messages: [...messages, firstMessage, toolResult(firstMessage, "file body")] },
			"high",
		);
		expect((await output).content).toEqual([{ type: "text", text: "file body" }]);
		fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
		fake.turns[0].resolve({ stopReason: "end_turn" });
		const secondMessage = await second;
		expect(secondMessage.stopReason).toBe("stop");
		expect(textOf(secondMessage)).toBe("Done.");
	});
});

interface MockRequest {
	system: unknown;
	tools: string[];
	roles: string[];
}

/** OpenAI-style streaming chat completions: calls the first tool once, then echoes its result. */
function mockMistral() {
	const requests: MockRequest[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async request => {
			if (request.method !== "POST") return Response.json({ object: "list", data: [] });
			const body = (await request.json()) as {
				messages: { role: string; content: unknown }[];
				tools?: { function: { name: string } }[];
			};
			const names = (body.tools ?? []).map(tool => tool.function.name);
			requests.push({ system: body.messages[0]?.content, tools: names, roles: body.messages.map(m => m.role) });
			if (JSON.stringify(body.messages).includes("BUDGET")) {
				return Response.json(
					{
						object: "error",
						message: "Vibe budget exhausted.",
						type: "billing_vibe_budget_exhausted",
						code: "2304",
					},
					{ status: 402 },
				);
			}
			const last = body.messages.at(-1);
			const deltas: Record<string, unknown>[] =
				last?.role === "tool" || names.length === 0
					? [{ role: "assistant", content: `Tool said: ${JSON.stringify(last?.content)}` }]
					: [
							{ role: "assistant", content: "" },
							{
								tool_calls: [
									{
										index: 0,
										id: "call_mock",
										type: "function",
										function: { name: names[0], arguments: JSON.stringify({ path: "a.txt" }) },
									},
								],
							},
						];
			const finish = last?.role === "tool" || names.length === 0 ? "stop" : "tool_calls";
			const chunk = (delta: Record<string, unknown>, finishReason: string | null, usage?: unknown) =>
				`data: ${JSON.stringify({
					id: "chatcmpl-mock",
					object: "chat.completion.chunk",
					created: 0,
					model: "mock-model",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
					...(usage ? { usage } : {}),
				})}\n\n`;
			const events = [
				...deltas.map(delta => chunk(delta, null)),
				chunk({}, finish, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
				"data: [DONE]\n\n",
			];
			return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { server, requests };
}

const vibeInstalled = Boolean($which("vibe-acp") && $which("nc"));

describe.skipIf(!vibeInstalled)("Mistral Vibe CLI provider against vibe-acp", () => {
	it("bridges omp's tools and system prompt through the legacy harness", async () => {
		const mock = mockMistral();
		const cwd = await mkdtemp(path.join(tmpdir(), "vibe-e2e-"));
		const sessions = new Map<string, ProviderSessionState>();
		cleanup.push(async () => {
			for (const host of sessions.values()) await (host as VibeHost).dispose();
			mock.server.stop(true);
			await rm(cwd, { recursive: true, force: true });
		});
		const model = vibeModel("mock-model", `http://127.0.0.1:${mock.server.port}/v1`, false);
		const options = { apiKey: "test-key", sessionId: "e2e", providerSessionState: sessions, cwd };
		const messages = [user("read a.txt")];
		const context = { systemPrompt: ["You are the omp test agent."], messages, tools };
		const vibeHomes = async () =>
			(await readdir(tmpdir())).filter(name => name.startsWith("omp-vibe-") && name !== "omp-vibe-store");
		const homesBefore = await vibeHomes();

		const first = await streamMistralVibeCli(model, context, options).result();
		expect(first.errorMessage).toBeUndefined();
		expect(first.stopReason).toBe("toolUse");
		expect(first.content.find(block => block.type === "toolCall")).toMatchObject({
			name: "read",
			arguments: { path: "a.txt" },
		});
		expect(mock.requests[0]).toMatchObject({ system: "You are the omp test agent.", tools: ["omp_read"] });

		// The host releases its step after publishing toolUse; real tool execution yields at least this long.
		const executed = Promise.withResolvers<void>();
		setImmediate(executed.resolve);
		await executed.promise;
		const second = await streamMistralVibeCli(
			model,
			{ ...context, messages: [...messages, first, toolResult(first, "FILE BODY")] },
			options,
		).result();
		expect(second.errorMessage).toBeUndefined();
		expect(second.stopReason).toBe("stop");
		expect(textOf(second)).toContain("FILE BODY");
		expect(mock.requests.at(-1)?.roles.at(-1)).toBe("tool");
		// A session closed while omp exits gets no chance to await cleanup.
		for (const host of sessions.values()) host.close();
		expect(await vibeHomes()).toEqual(homesBefore);
	}, 60_000);

	it("fails a request Vibe's plan rejects with its HTTP status so model fallback applies", async () => {
		const mock = mockMistral();
		const cwd = await mkdtemp(path.join(tmpdir(), "vibe-e2e-"));
		cleanup.push(async () => {
			mock.server.stop(true);
			await rm(cwd, { recursive: true, force: true });
		});
		const model = vibeModel("mock-model", `http://127.0.0.1:${mock.server.port}/v1`, false);
		const result = await streamMistralVibeCli(
			model,
			{ systemPrompt: ["test"], messages: [user("BUDGET")], tools },
			{ apiKey: "test-key", cwd },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(402);
		expect(AIError.isUsageLimitOutcome(result.errorStatus, result.errorMessage ?? "")).toBe(true);
	}, 60_000);
});
