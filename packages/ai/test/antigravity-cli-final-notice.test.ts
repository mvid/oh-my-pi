import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AgyHost, type AgyTransportOptions } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "claude-opus-5-5",
	name: "Test model",
	baseUrl: "",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: false,
});

/** Runs one agy turn that streams `chunks` as agent text, then ends normally. */
async function turn(chunks: string[]) {
	const dir = await mkdtemp(path.join(tmpdir(), "agy-final-notice-"));
	const sessionId = crypto.randomUUID();
	const abort = new AbortController();
	const exit = Promise.withResolvers<number>();
	let transport: AgyTransportOptions | undefined;
	const host = new AgyHost({
		startTransport: async options => {
			transport = options;
			return {
				connection: {
					signal: abort.signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => ({ sessionId }),
					loadSession: async () => ({}),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async () => {
						for (const text of chunks) {
							transport?.onUpdate({
								sessionId,
								update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
							});
						}
						return { stopReason: "end_turn" };
					},
					cancel: async () => {},
				},
				exited: exit.promise,
				close: () => {
					abort.abort();
					exit.resolve(0);
				},
			};
		},
	});
	const writer = new StepWriter(model, new AssistantMessageEventStream());
	const error: unknown = await host
		.step(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] }, { geminiDir: dir }, writer)
		.then(
			() => undefined,
			cause => cause,
		);
	await host.dispose();
	await rm(dir, { recursive: true, force: true });
	const text = writer.output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
	return { writer, error, text };
}

describe("AgyHost final executor notices", () => {
	it("fails a turn agy's content filter ended as a classifier refusal", async () => {
		// agy 1.5.20 output, split mid-line the way ACP chunks can arrive.
		const { writer, error, text } = await turn([
			"\n⚠ agent executor error: generating and executing: A response attempt was blocked by content safety filters\nOutput ret",
			"ries exhausted after 4 attempts\n",
		]);
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(result.message).toContain("blocked by content safety filters");
		expect(AIError.is(result.id, AIError.Flag.ContentBlocked)).toBe(true);
		expect(writer.output.stopDetails?.type).toBe("refusal");
		// The blank line before the notice streams out first; it is not replay-unsafe output.
		expect(text.trim()).toBe("");
	});

	it("fails a turn that ended on any other executor error instead of replying with it", async () => {
		const { writer, error, text } = await turn([
			"\n⚠ agent executor error: generating and executing: upstream stream reset\nOutput retries exhausted after 4 attempts\n",
		]);
		expect(error).toBeInstanceOf(AIError.ProviderResponseError);
		expect(writer.output.stopDetails).toBeUndefined();
		expect(text.trim()).toBe("");
	});

	it("keeps an executor-error-shaped passage as text when the reply continues past it", async () => {
		const chunks = [
			"Before.\n⚠ agent executor error: example\nOutput retries exhausted after 4 attempts",
			"\nThat is what agy prints.",
		];
		const { error, text } = await turn(chunks);
		expect(error).toBeUndefined();
		expect(text).toBe(chunks.join(""));
	});
});
