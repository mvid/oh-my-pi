/**
 * Runs `vibe-acp --legacy-harness` behind the Antigravity CLI host's ACP lifecycle.
 * Only the legacy harness honors an agent profile's system prompt and tool allowlist;
 * the default harness always adds Vibe's own shell and file tools. Each process gets a
 * private VIBE_HOME with its config, omp's tools as one MCP server, and one agent
 * profile per system prompt.
 */
import { rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $which, isRecord } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	type CloseSessionRequest,
	type InitializeRequest,
	type LoadSessionResponse,
	type NewSessionRequest,
	type NewSessionResponse,
	ndJsonStream,
	type PromptRequest,
	type SessionConfigOption,
	type SessionNotification,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
} from "@oh-my-pi/pi-utils/acp";
import type { Model } from "../../types";
import type { AgyConnection, AgyTransport, AgyTransportOptions } from "../antigravity-cli/host";
import { McpBridge } from "../antigravity-cli/mcp-bridge";

const MCP_SERVER = "omp";
// AgyHost pairs each MCP call with a tool_call update titled like agy's IDE tools.
const AGY_TOOL_PREFIX = "mcp_ide-tools_";
// Must outlast AgyHost's hold limit, which detaches a parked call before Vibe gives up on it.
const TOOL_TIMEOUT_SEC = 600;

/** What one Vibe process is configured for; a changed model needs a new process. */
export interface VibeSettings {
	model: Model;
	/** Vibe plan API key; without one, Vibe uses its own CLI sign-in. */
	apiKey?: string;
}

/** Production transport; every resource is released if spawning or setup throws. */
export async function startVibeTransport(options: AgyTransportOptions, settings: VibeSettings): Promise<AgyTransport> {
	const binary = $which("vibe-acp");
	if (!binary) {
		throw new Error("Mistral Vibe CLI needs vibe-acp on PATH. Install it with `uv tool install mistral-vibe`.");
	}
	if (!$which("nc")) throw new Error("Mistral Vibe CLI needs nc (netcat) on PATH for its tool bridge");
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-vibe-"));
	// Vibe restarts its MCP server whenever it reloads a session runtime, so reconnects are routine.
	const bridge = new McpBridge(options.tools, options.onCall, undefined, false);
	let child: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		bridge.close();
		child?.kill("SIGKILL");
		// Synchronous: a session closed during process exit never reaches an awaited removal.
		// A leftover temp directory must not interrupt the host's failure handling.
		try {
			rmSync(home, { recursive: true, force: true });
		} catch {}
	};
	try {
		await Bun.write(path.join(home, "config.toml"), vibeConfig(settings.model, bridge.port));
		options.signal.throwIfAborted();
		child = Bun.spawn([binary, "--legacy-harness"], {
			cwd: options.cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
			env: { ...Bun.env, VIBE_HOME: home, ...(settings.apiKey ? { MISTRAL_API_KEY: settings.apiKey } : {}) },
		});
		const stdin = child.stdin;
		const input = new WritableStream<Uint8Array>({
			write: async chunk => {
				stdin.write(chunk);
				await stdin.flush();
			},
			close: async () => {
				await stdin.end();
			},
		});
		// Updates only follow requests, which start after `connection` exists.
		const inner = new ClientSideConnection(
			() => ({
				requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: notification => options.onUpdate(connection.hostNotification(notification)),
			}),
			ndJsonStream(input, child.stdout),
		);
		const connection = new VibeConnection(inner, home);
		return { connection, exited: child.exited, close };
	} catch (error) {
		close();
		throw error;
	}
}

/** Translates AgyHost's agy-specific ACP usage into Vibe's. */
export class VibeConnection implements AgyConnection {
	readonly #inner: AgyConnection;
	readonly #home: string;
	readonly #vibeIds = new Map<string, string>();
	readonly #hostIds = new Map<string, string>();

	constructor(inner: AgyConnection, home: string) {
		this.#inner = inner;
		this.#home = home;
	}

	get signal(): AbortSignal {
		return this.#inner.signal;
	}

	initialize(params: InitializeRequest) {
		return this.#inner.initialize(params);
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		const mode = await this.#agentProfile(systemPrompt(params._meta));
		const created = await this.#inner.newSession({ cwd: params.cwd, mcpServers: [] });
		const configured = await this.#inner.setSessionConfigOption({
			sessionId: created.sessionId,
			configId: "mode",
			value: mode,
		});
		// AgyHost requires RFC 4122 conversation ids; Vibe's ids do not always qualify.
		const id = crypto.randomUUID();
		this.#vibeIds.set(id, created.sessionId);
		this.#hostIds.set(created.sessionId, id);
		return { sessionId: id, configOptions: hostOptions(configured.configOptions) };
	}

	/** Session logging is off, so AgyHost replays the transcript into a new session instead. */
	async loadSession(): Promise<LoadSessionResponse> {
		throw new Error("Mistral Vibe CLI sessions are not persisted");
	}

	async closeSession(params: CloseSessionRequest) {
		const sessionId = this.#vibeId(params.sessionId);
		this.#vibeIds.delete(params.sessionId);
		this.#hostIds.delete(sessionId);
		return this.#inner.closeSession({ sessionId });
	}

	async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		const response = await this.#inner.setSessionConfigOption({
			sessionId: this.#vibeId(params.sessionId),
			configId: params.configId === "thought_level" ? "thinking" : params.configId,
			value: params.value,
		});
		return { configOptions: hostOptions(response.configOptions) ?? [] };
	}

	prompt(params: PromptRequest) {
		return this.#inner.prompt({ sessionId: this.#vibeId(params.sessionId), prompt: params.prompt });
	}

	cancel(params: { sessionId: string }) {
		return this.#inner.cancel({ sessionId: this.#vibeId(params.sessionId) });
	}

	/** Maps Vibe's session id back and titles bridged tool calls the way AgyHost expects. */
	hostNotification(notification: SessionNotification): SessionNotification {
		const sessionId = this.#hostIds.get(notification.sessionId) ?? notification.sessionId;
		const update = notification.update;
		if (update.sessionUpdate !== "tool_call") return { ...notification, sessionId };
		const name = typeof update._meta?.tool_name === "string" ? update._meta.tool_name : update.title;
		if (!name.startsWith(`${MCP_SERVER}_`)) return { ...notification, sessionId };
		return {
			...notification,
			sessionId,
			update: { ...update, title: AGY_TOOL_PREFIX + name.slice(MCP_SERVER.length + 1) },
		};
	}

	#vibeId(id: string): string {
		const vibeId = this.#vibeIds.get(id);
		if (!vibeId) throw new Error("Mistral Vibe CLI session is unavailable");
		return vibeId;
	}

	/** Content-addressed, so concurrent sessions never rewrite a profile in use. */
	async #agentProfile(system: string): Promise<string> {
		const id = `omp-${new Bun.CryptoHasher("sha256").update(system).digest("hex").slice(0, 16)}`;
		const profile = path.join(this.#home, "agents", `${id}.toml`);
		if (!(await Bun.file(profile).exists())) {
			await Bun.write(path.join(this.#home, "prompts", `${id}.md`), system);
			await Bun.write(
				profile,
				[
					'display_name = "omp"',
					'agent_type = "agent"',
					'safety = "yolo"',
					`system_prompt_id = ${toml(id)}`,
					`enabled_tools = [${toml(`${MCP_SERVER}_*`)}]`,
					"bypass_tool_permissions = true",
					"",
				].join("\n"),
			);
		}
		return id;
	}
}

/** AgyHost passes the system prompt the way agy accepts it. */
function systemPrompt(meta: Record<string, unknown> | null | undefined): string {
	const antigravity = meta?.antigravity;
	const prompt = isRecord(antigravity) ? antigravity.systemPrompt : undefined;
	return isRecord(prompt) && typeof prompt.append === "string" ? prompt.append : "";
}

/** Vibe's `thinking` option is agy's `thought_level`. */
function hostOptions(options: SessionConfigOption[] | null | undefined): SessionConfigOption[] | undefined {
	return options?.map(option => (option.id === "thinking" ? { ...option, id: "thought_level" } : option));
}

/** Vibe config for one process: no telemetry, updates, session files or project context. */
export function vibeConfig(model: Model, mcpPort: number): string {
	return [
		`active_model = ${toml(model.id)}`,
		"enable_telemetry = false",
		"enable_update_checks = false",
		"enable_auto_update = false",
		"enable_notifications = false",
		"enable_connectors = false",
		"include_commit_signature = false",
		"include_project_context = false",
		"include_model_info = false",
		"include_prompt_detail = false",
		"",
		"[session_logging]",
		"enabled = false",
		"generate_titles = false",
		"",
		"[[providers]]",
		'name = "mistral"',
		`api_base = ${toml(model.baseUrl)}`,
		'api_style = "openai"',
		'backend = "mistral"',
		'reasoning_field_name = "reasoning_content"',
		'api_key_env_var = "MISTRAL_API_KEY"',
		"",
		"[[models]]",
		`name = ${toml(model.id)}`,
		'provider = "mistral"',
		`alias = ${toml(model.id)}`,
		// Vibe's own settings for its reasoning and non-reasoning models.
		`temperature = ${model.reasoning ? "1.0" : "0.2"}`,
		`thinking = ${toml(model.reasoning ? "high" : "off")}`,
		`supports_images = ${model.input.includes("image")}`,
		`max_context_length = ${model.contextWindow}`,
		"",
		"[[mcp_servers]]",
		`name = ${toml(MCP_SERVER)}`,
		'transport = "stdio"',
		'command = "nc"',
		`args = ["127.0.0.1", "${mcpPort}"]`,
		`tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`,
		"",
	].join("\n");
}

/** A TOML basic string; JSON string escapes are valid TOML escapes. */
function toml(value: string): string {
	return JSON.stringify(value);
}
