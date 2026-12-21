import { readFile } from "node:fs/promises";
import { request } from "node:http";
import * as zlib from "node:zlib";
import type { Plugin } from "@opencode/plugin";

// This module is embedded as source and loaded by the operator's OpenCode process.
// Type-only imports keep its private package independent of the installation layout.

export interface TurnSettings {
	token: string;
	tool: string;
	schema?: Record<string, unknown>;
	system?: string;
	replaceSystem?: boolean;
	allowed?: string[];
	disabled?: string[];
	native?: {
		socket: string;
		checkResult: boolean;
		secret: string;
		definitions: {
			name: string;
			description: string;
			input: Record<string, unknown>;
		}[];
	};
	agent?: {
		id: string;
		description: string;
		prompt: string;
		enabled: string[];
		disabled: string[];
	};
}

type TurnState = {
	submission?: "reserved" | "accepted";
	correcting?: boolean;
	transport: "pending" | "enforced" | "unsupported";
	shells: Set<string>;
	reports: Map<string, string>;
	wake?: () => void;
};

type QueuedPrompt = {
	messageID: string;
	tagged: boolean;
	steering: boolean;
};

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResultFunction(tool: unknown, name: string) {
	return (
		record(tool) &&
		tool.type === "function" &&
		tool.name === name &&
		record(tool.parameters)
	);
}

// Gemini Interactions and OpenAI Responses use the same flat function declarations.
// Only Responses supports strict. https://ai.google.dev/api/interactions
function requireInteractionResultTool(
	body: Record<string, unknown>,
	name: string,
) {
	const { generation_config: config = {} } = body;
	if (!record(config))
		throw new Error("Invalid Interactions generation_config");
	const choice = config.tool_choice;
	let mode = choice;
	let required: unknown = "any";
	if (record(choice)) {
		const allowed = choice.allowed_tools;
		if (
			!record(allowed) ||
			!Array.isArray(allowed.tools) ||
			!allowed.tools.every((tool) => typeof tool === "string")
		)
			throw new Error("Invalid Interactions allowed_tools");
		mode = allowed.mode;
		required = { ...choice, allowed_tools: { ...allowed, mode: "any" } };
	}
	if (mode === "none") return body;
	if (
		mode !== undefined &&
		mode !== "auto" &&
		mode !== "any" &&
		mode !== "validated"
	)
		throw new Error("Invalid Interactions tool_choice mode");
	if (
		!Array.isArray(body.tools) ||
		!body.tools.some((tool) => isResultFunction(tool, name))
	)
		throw new Error(
			"OpenCode did not encode the Archon result tool on the Interactions transport",
		);
	return { ...body, generation_config: { ...config, tool_choice: required } };
}

// V2 exposes tool definitions in session.context, but only exposes tool choice after
// the driver encodes its request. Inspect the declared tool, independent of backend ID.
export function requireResultTool(body: unknown, name: string, url?: string) {
	if (record(body) && url && /\/interactions\/?$/.test(new URL(url).pathname))
		return requireInteractionResultTool(body, name);
	if (record(body) && Array.isArray(body.tools)) {
		const nativeChoice = body.tool_choice;
		const geminiConfig =
			record(body.toolConfig) && body.toolConfig.functionCallingConfig;
		if (
			nativeChoice === "none" ||
			(record(nativeChoice) && nativeChoice.type === "none") ||
			(record(geminiConfig) && geminiConfig.mode === "NONE")
		)
			return body;
		const openAIChoice =
			nativeChoice == null || nativeChoice === "auto"
				? "required"
				: nativeChoice;
		for (const tool of body.tools) {
			if (!record(tool)) continue;
			if (
				record(tool.function) &&
				tool.function.name === name &&
				record(tool.function.parameters)
			) {
				const definition = { ...tool.function, strict: true };
				return {
					...body,
					tools: body.tools.map((t) =>
						t === tool ? { ...tool, function: definition } : t,
					),
					tool_choice: openAIChoice,
				};
			}
			if (isResultFunction(tool, name)) {
				return {
					...body,
					tools: body.tools.map((t) =>
						t === tool ? { ...tool, strict: true } : t,
					),
					tool_choice: openAIChoice,
				};
			}
			if (tool.name === name && record(tool.input_schema)) {
				return {
					...body,
					tools: body.tools.map((t) =>
						t === tool ? { ...tool, strict: true } : t,
					),
					tool_choice:
						record(nativeChoice) && nativeChoice.type !== "auto"
							? nativeChoice
							: { ...(record(nativeChoice) ? nativeChoice : {}), type: "any" },
				};
			}
			if (
				Array.isArray(tool.functionDeclarations) &&
				tool.functionDeclarations.some(
					(d) =>
						record(d) &&
						d.name === name &&
						(record(d.parameters) || record(d.parametersJsonSchema)),
				)
			) {
				const config = record(body.toolConfig) ? body.toolConfig : {};
				return {
					...body,
					toolConfig: {
						...config,
						functionCallingConfig: {
							...(record(geminiConfig) ? geminiConfig : {}),
							mode: "ANY",
						},
					},
				};
			}
		}
	}
	throw new Error(
		"OpenCode did not encode the Archon result tool on a supported structured-output transport",
	);
}

type SyncCodec = (bytes: Uint8Array) => Uint8Array;
type Compressor = (
	bytes: Uint8Array,
	callback: (error: Error | null, result: Uint8Array) => void,
) => void;

// `node:zlib` grows codecs over time (zstd arrived later), and OpenCode feature-detects
// them itself, so a runtime without one must degrade instead of failing to load.
const extras = zlib as {
	zstdDecompressSync?: SyncCodec;
	zstdCompress?: Compressor;
};

// OpenCode compresses model request bodies (2.4 turns it on by default for
// opencode.ai endpoints) and hands the still-encoded request to the `http.request`
// hook, so the body has to be decoded before it can be read as JSON.
const decompressors: Readonly<Record<string, SyncCodec | undefined>> = {
	gzip: zlib.gunzipSync,
	deflate: zlib.inflateSync,
	br: zlib.brotliDecompressSync,
	zstd: extras.zstdDecompressSync,
};

// The rewrite sends the body back in the encoding the caller chose: dropping it would
// inflate a turn's request several-fold and hard-fail against endpoints with a body
// limit. Compression runs off the main thread for the same reason OpenCode moved its
// own to async node:zlib — a payload can be megabytes of base64.
const compressors: Readonly<Record<string, Compressor | undefined>> = {
	gzip: zlib.gzip,
	deflate: zlib.deflate,
	br: zlib.brotliCompress,
	zstd: extras.zstdCompress,
};

/** The caller's encoding, normalized, or nothing when the body is plain. */
function bodyEncoding(request: Request) {
	const value = request.headers.get("content-encoding")?.trim().toLowerCase();
	if (!value || value === "identity") return undefined;
	return value === "x-gzip" ? "gzip" : value;
}

function decodeRequestBody(bytes: Uint8Array, encoding: string) {
	const decompress = decompressors[encoding];
	if (!decompress)
		throw new Error(
			`OpenCode encoded the request body with an unsupported ${encoding} encoding`,
		);
	return decompress(bytes);
}

async function readJsonRequestBody(
	request: Request,
	encoding: string | undefined,
) {
	const bytes = new Uint8Array(await request.clone().arrayBuffer());
	return JSON.parse(
		new TextDecoder().decode(
			encoding === undefined ? bytes : decodeRequestBody(bytes, encoding),
		),
	) as unknown;
}

function compressBody(bytes: Uint8Array, compress: Compressor) {
	return new Promise<Uint8Array>((resolve, reject) => {
		compress(bytes, (error, result) =>
			error ? reject(error) : resolve(result),
		);
	});
}

/**
 * Re-encode a rewritten body in the caller's encoding. A runtime without that codec,
 * or a failed compression, falls back to plain JSON: the caller must then drop the
 * header it no longer satisfies.
 */
async function encodeRequestBody(
	body: unknown,
	encoding: string | undefined,
): Promise<{ body: string | Uint8Array; encoding?: string }> {
	const json = JSON.stringify(body);
	const compress = encoding === undefined ? undefined : compressors[encoding];
	if (encoding === undefined || compress === undefined) return { body: json };
	try {
		return {
			body: await compressBody(new TextEncoder().encode(json), compress),
			encoding,
		};
	} catch {
		return { body: json };
	}
}

function invokeTool(
	bridge: NonNullable<TurnSettings["native"]>,
	call: object,
	signal: AbortSignal,
) {
	return new Promise<string>((resolve, reject) => {
		const req = request(
			{
				socketPath: bridge.socket,
				method: "POST",
				signal,
				headers: {
					authorization: `Bearer ${bridge.secret}`,
					"content-type": "application/json",
				},
			},
			(res) => {
				let content = "";
				res.setEncoding("utf8");
				res.on("data", (part) => {
					content += part;
				});
				res.once("error", reject);
				res.once("end", () =>
					res.statusCode === 200
						? resolve(content)
						: reject(
								Error(
									res.statusCode === 422 ? content : "Archon tool call failed",
								),
							),
				);
			},
		);
		req.once("error", reject);
		req.end(JSON.stringify(call));
	});
}

export default {
	id: "archon.workflow-turn",
	async setup(ctx) {
		const settings: TurnSettings = JSON.parse(
			await readFile(ctx.options.settings, "utf8"),
		);
		// The provider normally gives each turn its own service, so this map holds
		// one entry. A multiplexed service keeps one entry per token-bearing
		// session. A prompt that is queued behind a running turn is applied only
		// when its message appears in a request context.
		const turns = new Map<string, TurnState>();
		const retire = (sessionID: string) => {
			turns.get(sessionID)?.wake?.();
			turns.delete(sessionID);
		};
		const queued = new Map<string, QueuedPrompt[]>();
		const allowed = settings.allowed && new Set(settings.allowed);
		const disabled = new Set(settings.disabled ?? settings.agent?.disabled);
		const permitted = (name: string) =>
			!disabled.has(name.toLowerCase()) &&
			(!allowed || allowed.has(name.toLowerCase()));
		const native = settings.native;
		if (native) {
			await ctx.tool.transform((editor) => {
				for (const { name, input, description } of native.definitions) {
					if (editor.get(name))
						throw Error("Archon tool conflicts with an OpenCode tool");
					editor.add({
						name,
						description,
						input,
						options: { codemode: false },
						execute: async (args, context) => {
							const state = turns.get(context.sessionID);
							if (
								!state ||
								state.submission ||
								state.correcting ||
								!permitted(name)
							)
								throw Error("Archon tool is inactive for this session");
							const content = await invokeTool(
								native,
								{
									name,
									input: args,
									sessionID: context.sessionID,
									id: context.id,
									messageID: context.messageID,
								},
								context.signal,
							);
							return { content };
						},
					});
				}
			});
		}
		if (settings.agent || allowed || disabled.size || native?.checkResult) {
			const enabled = new Set([
				...(settings.agent?.enabled ?? []),
				...(allowed ?? []),
			]);
			// V1 toggles only the named tools. Promote an explicitly enabled V2 tool
			// out of Code Mode without granting permission to execute it.
			await ctx.tool.transform((editor) => {
				for (const name of enabled)
					editor.update(name, (tool) => {
						const { pinned: _pinned, ...options } = tool.options ?? {};
						tool.options = { ...options, codemode: false };
					});
				for (const tool of editor.list())
					if (!permitted(tool.id)) editor.remove(tool.id);
			});
			await ctx.tool.hook("execute.before", (event) => {
				if (
					(turns.get(event.sessionID)?.correcting || !permitted(event.tool)) &&
					!(settings.schema && event.tool === settings.tool)
				)
					throw Error("Tool denied by workflow scope");
			});
		}
		if (settings.agent) {
			const { id, description, prompt } = settings.agent;
			await ctx.agent.transform((editor) =>
				editor.update(id, (agent) => {
					agent.description = description;
					agent.system = prompt;
				}),
			);
		}
		await ctx.session.hook("retry", (event) => {
			if (turns.has(event.sessionID)) event.decision = { retry: false };
		});
		await ctx.session.hook("prompt", (event) => {
			// OpenCode calls this hook when the prompt is queued, not when it is
			// delivered. Activation is deferred so queuing a tagged follow-up
			// cannot change an ordinary or Archon turn that is already running.
			let pending = queued.get(event.sessionID);
			if (!pending) {
				pending = [];
				queued.set(event.sessionID, pending);
			}
			pending.push({
				messageID: String(event.messageID),
				tagged: event.metadata?.archonTurn === settings.token,
				steering: event.metadata?.archonSteer === true,
			});
		});
		const schema = settings.schema;
		if (schema) {
			// A direct foreground timeout returns a successful, still-running shell.
			// Explicit background jobs (e.g. servers) need never finish this turn.
			// https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts
			await ctx.tool.hook("execute.after", (event) => {
				if (
					event.tool !== "shell" ||
					event.status !== "completed" ||
					!record(event.input) ||
					(event.input.background !== undefined &&
						event.input.background !== false)
				)
					return;
				const metadata = event.result.metadata;
				if (
					metadata?.status === "running" &&
					typeof metadata.shellID === "string" &&
					metadata.shellID
				)
					turns.get(event.sessionID)?.shells.add(metadata.shellID);
			});
			await ctx.tool.transform((editor) =>
				editor.add({
					name: settings.tool,
					description:
						"Submit the final result after completing the requested work. Its arguments must satisfy the supplied JSON Schema.",
					options: { codemode: false },
					input: schema,
					execute: async (input, context) => {
						const state = turns.get(context.sessionID);
						if (!state || state.submission)
							throw new Error("Result tool is inactive for this session");
						if (state.transport !== "enforced") {
							state.transport = "unsupported";
							throw new Error(
								"OpenCode driver did not use a supported structured-output transport",
							);
						}
						// Reserve the slot before awaiting validation. A second submission in
						// the same model step must never race the first.
						state.submission = "reserved";
						if (native?.checkResult) {
							const verdict = await invokeTool(
								native,
								{
									name: settings.tool,
									input,
									sessionID: context.sessionID,
									id: context.id,
									messageID: context.messageID,
								},
								context.signal,
							);
							if (verdict.startsWith("invalid: ")) {
								const reason = verdict.slice("invalid: ".length);
								if (state.correcting) throw Error(reason);
								state.correcting = true;
								state.submission = undefined;
								state.transport = "pending";
								throw Error(
									`${reason} Correct it once using only the result tool.`,
								);
							}
							if (verdict !== "accepted")
								throw Error("Archon could not confirm result validation.");
						}
						state.submission = "accepted";
						return { content: "Result submitted. The work is complete." };
					},
				}),
			);
		}
		await ctx.session.hook("context", (event) => {
			const pending = queued.get(event.sessionID);
			if (pending) {
				const delivered = pending
					.map((entry, order) => ({
						entry,
						order,
						position: event.messages.findIndex(
							(message) => String(message.id) === entry.messageID,
						),
					}))
					.filter(({ position }) => position >= 0)
					.sort((a, b) => a.position - b.position || a.order - b.order);
				if (delivered.length) {
					// Steering can put several prompts in one request. Consume all of
					// them; the last delivered prompt decides this turn.
					const consumed = new Set(delivered.map(({ entry }) => entry));
					const remaining = pending.filter((entry) => !consumed.has(entry));
					if (remaining.length) queued.set(event.sessionID, remaining);
					else queued.delete(event.sessionID);
					let active = turns.has(event.sessionID);
					for (const { entry } of delivered) {
						if (entry.tagged && entry.steering && !active)
							throw new Error("Steering requires an active Archon turn");
						active = entry.tagged;
					}
					const last = delivered[delivered.length - 1].entry;
					if (last.tagged) {
						// A tagged retry can be delivered while the turn is still finishing.
						// Keep a submitted result final: Archon already holds that answer,
						// so reopening the tool would let a second one replace it.
						const previous = turns.get(event.sessionID);
						if (previous) previous.transport = "pending";
						else
							turns.set(event.sessionID, {
								shells: new Set(),
								reports: new Map(),
								transport: "pending",
							});
					} else retire(event.sessionID);
				}
			}
			const state = turns.get(event.sessionID);
			for (const name of Object.keys(event.tools)) {
				if (!permitted(name) && !(schema && name === settings.tool))
					delete event.tools[name];
			}
			if (!state) {
				for (const tool of native?.definitions ?? [])
					delete event.tools[tool.name];
				// Only a registered bridge tool is ours to hide. Without a schema the
				// bridge registers nothing, so a same-named native tool stays.
				if (schema) delete event.tools[settings.tool];
				return;
			}
			for (const tool of native?.definitions ?? []) {
				if (
					!state.submission &&
					!state.correcting &&
					!Object.hasOwn(event.tools, tool.name)
				)
					throw Error("Archon tool missing from the active turn");
			}
			if (settings.replaceSystem) {
				event.system.length = 0;
				if (settings.agent)
					event.system.push({ type: "text", text: settings.agent.prompt });
			}
			if (settings.system)
				event.system.push({ type: "text", text: settings.system });
			if (!schema) return;
			if (state.transport === "unsupported")
				throw new Error(
					"OpenCode driver did not use a supported structured-output transport",
				);
			state.transport = "pending";
			if (state.submission) {
				// V2 starts another model step after a completed tool. No more actions are needed.
				event.tools = {};
				event.system.push({
					type: "text",
					text:
						state.submission === "accepted"
							? "The final result has been submitted. Finish the turn now."
							: "Result submission failed. Return only the complete corrected JSON object matching the requested schema. Do not repeat the work.",
				});
			} else {
				if (!Object.hasOwn(event.tools, settings.tool))
					throw new Error(
						"OpenCode did not make the required result tool available",
					);
				if (state.correcting) {
					event.tools = { [settings.tool]: event.tools[settings.tool] };
					event.system.push({
						type: "text",
						text: "Correct the previous result to satisfy the schema. Do not repeat the work.",
					});
					return;
				}
				event.system.push({
					type: "text",
					text: `Use ordinary tools as needed, then call ${settings.tool} exactly once with the final answer.`,
				});
			}
		});
		let eventsClosed = false;
		await ctx.session.hook("experimental.idle", (event) => {
			const state = turns.get(event.sessionID);
			// The runner checks its inbox again after this hook. Keep the same
			// structured turn alive until a promoted command's notice is enqueued.
			// A settling job can already be absent from event.background.
			// https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/llm.ts#L204-L213
			if (
				schema &&
				state?.shells.size &&
				!state.submission &&
				!state.correcting &&
				state.transport === "enforced" &&
				!eventsClosed
			) {
				for (const id of state.reports.values())
					if (state.shells.has(id)) return;
				return new Promise<void>((resolve) => {
					state.wake = resolve;
				});
			}
			// The final model step has finished. A later synthetic or operator
			// request in this session must not inherit the submitted turn.
			retire(event.sessionID);
			queued.delete(event.sessionID);
			// Text recovery has no result-tool execute hook to check the transport.
			// On 2.4.3 and 2.5.1 an idle hook error fails execution before success.
			if (
				schema &&
				state &&
				!state.submission &&
				state.transport !== "enforced"
			)
				throw Error(
					"OpenCode driver did not use a supported structured-output transport",
				);
		});
		// Interruption and failure do not run the idle hook. Retire the active
		// turn from the terminal event, but keep queued prompts for delivery.
		const lifecycle = new AbortController();
		const events = (async () => {
			try {
				for await (const event of ctx.event.subscribe({
					signal: lifecycle.signal,
				})) {
					switch (event.type) {
						case "session.execution.succeeded":
						case "session.execution.failed":
						case "session.execution.interrupted":
							retire(event.data.sessionID);
							break;
						case "session.inbox.enqueued": {
							const { sessionID, inboxID, item } = event.data;
							const state = turns.get(sessionID);
							if (!schema || !state || item.type !== "synthetic") break;
							const meta = item.payload.metadata;
							if (meta?.source !== "shell" || typeof meta.shellID !== "string")
								break;
							// A fast command can report before execute.after returns.
							state.reports.set(inboxID, meta.shellID);
							if (state.shells.has(meta.shellID)) {
								state.wake?.();
								state.wake = undefined;
							}
							break;
						}
						case "session.inbox.delivered":
						case "session.inbox.cancelled": {
							const state = turns.get(event.data.sessionID);
							const id = state?.reports.get(event.data.inboxID);
							if (state && id) {
								state.reports.delete(event.data.inboxID);
								state.shells.delete(id);
							}
							if (event.type === "session.inbox.delivered") break;
							const pending = queued.get(event.data.sessionID);
							if (!pending) break;
							const remaining = pending.filter(
								(entry) => entry.messageID !== String(event.data.inboxID),
							);
							if (remaining.length) queued.set(event.data.sessionID, remaining);
							else queued.delete(event.data.sessionID);
							break;
						}
						case "session.deleted":
							retire(event.data.sessionID);
							queued.delete(event.data.sessionID);
							break;
					}
				}
			} catch {
				// Plugin teardown or a closed event stream.
			} finally {
				eventsClosed = true;
				for (const [sessionID, state] of turns)
					if (state.wake) retire(sessionID);
			}
		})();
		if (schema) {
			const constrain = (state: TurnState, body: unknown, url?: string) => {
				const constrained = requireResultTool(body, settings.tool, url);
				// A native no-tools step leaves the request unchanged and cannot submit.
				state.transport = constrained === body ? "unsupported" : "enforced";
				return constrained;
			};
			await ctx.session.hook("http.request", async (event) => {
				const state = turns.get(event.sessionID);
				if (!state || event.kind !== "primary" || state.submission) return;
				try {
					const original = event.request;
					const encoding = bodyEncoding(original);
					const body = constrain(
						state,
						await readJsonRequestBody(original, encoding),
						original.url,
					);
					const rewritten = await encodeRequestBody(body, encoding);
					const headers = new Headers(original.headers);
					headers.delete("content-length");
					// OpenCode sends the hook's bytes with the hook's headers, so the header
					// has to match the body that was actually produced.
					if (rewritten.encoding === undefined)
						headers.delete("content-encoding");
					else headers.set("content-encoding", rewritten.encoding);
					event.request = new Request(original, {
						headers,
						body:
							typeof rewritten.body === "string"
								? rewritten.body
								: new Uint8Array(rewritten.body),
					});
				} catch {
					state.transport = "unsupported";
					throw new Error(
						"OpenCode needs a supported structured-output transport with a readable JSON HTTP request containing the result tool",
					);
				}
			});
			await ctx.session.hook("experimental.ws.send", (event) => {
				const state = turns.get(event.sessionID);
				if (!state || event.kind !== "primary" || state.submission) return;
				try {
					event.frame = JSON.stringify(
						constrain(state, JSON.parse(event.frame)),
					);
				} catch {
					state.transport = "unsupported";
					throw new Error(
						"OpenCode needs a supported structured-output transport with a JSON WebSocket frame containing the result tool",
					);
				}
			});
		}
		return () => {
			lifecycle.abort();
			return events;
		};
	},
} satisfies Plugin.Plugin;
