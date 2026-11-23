/**
 * Mistral Vibe CLI provider: inference runs through the official `vibe-acp` client
 * on the Vibe plan, with omp's tools bridged over MCP. The Antigravity CLI host owns
 * the stateful ACP turn and the tool calls parked between omp stream calls.
 */
import * as os from "node:os";
import * as path from "node:path";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as AIError from "../error";
import { ProviderHttpError } from "../error/classes";
import type { Context, Model, StreamFunction, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { AgyHost, type AgyHostOptions } from "./antigravity-cli/host";
import { StepWriter } from "./antigravity-cli/step-writer";
import { startVibeTransport, type VibeSettings } from "./mistral-vibe-cli/transport";

/** Per-request settings supported by the ACP transport. */
export interface MistralVibeCliOptions extends StreamOptions {
	/** Selected model's Vibe `thinking` level. */
	reasoning?: Effort;
}

// AgyHost derives agy conversation-store paths from this directory; Vibe never writes there.
const STORE_DIR = path.join(os.tmpdir(), "omp-vibe-store");
// Vibe reports a failed model call as a JSON-RPC error carrying "status: 402 Payment Required" (legacy
// harness) or "Status 402. Body: …" (default harness).
const API_STATUS = /\bstatus:? (\d{3})\b/i;

/** One Vibe-backed host; `settings` follow the latest request. */
export class VibeHost extends AgyHost {
	readonly settings: VibeSettings;

	constructor(settings: VibeSettings, options: AgyHostOptions = {}) {
		super(STORE_DIR, { startTransport: transport => startVibeTransport(transport, settings), ...options });
		this.settings = settings;
	}
}

/** Streams one assistant step while retaining Vibe's unfinished turn across tool results. */
export const streamMistralVibeCli: StreamFunction<"vibe-acp"> = (
	model: Model<"vibe-acp">,
	context: Context,
	options: MistralVibeCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	void runStep(model, context, options, writer).catch(async error => {
		writer.fail(
			await AIError.finalize(vibeError(error), {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options.signal,
			}),
		);
	});
	return stream;
};

async function runStep(
	model: Model<"vibe-acp">,
	context: Context,
	options: MistralVibeCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	const apiKey = options.apiKey;
	const account = apiKey ? Bun.hash(apiKey).toString(36) : "cli-login";
	const key = `vibe-acp:${account}:${options.sessionId ?? "default"}`;
	const sessions = options.providerSessionState;
	const existing = sessions?.get(key);
	const host = existing instanceof VibeHost ? existing : new VibeHost({ model, apiKey });
	if (sessions && host !== existing) sessions.set(key, host);
	host.settings.model = model;
	const stepOptions = {
		cwd: options.cwd,
		reasoning: options.reasoning,
		signal: options.signal,
		// Each Vibe process is configured for one model, so a model switch restarts it.
		credentialVersion: model.id,
	};
	try {
		await host.step(model, context, stepOptions, writer);
	} finally {
		// Without retained session state, the next request replays the transcript into a new process.
		if (!sessions) await host.dispose();
	}
}

/** Surfaces Vibe's provider status (402 budget, 429 rate limit) and names this provider in host errors. */
function vibeError(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const message = error.message.replaceAll("Antigravity CLI", "Mistral Vibe CLI");
	const status = API_STATUS.exec(message)?.[1];
	if (status) return new ProviderHttpError(message, Number(status), { cause: error });
	return message === error.message ? error : new Error(message, { cause: error });
}
