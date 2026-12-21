import {
	type AgentDefinition,
	agentDefinitionSchema,
	findStrictSchemaIssues,
	type IAgentProvider,
	type MessageChunk,
	normalizeJsonSchemaForOpenAiStrict,
	type ResultChunk,
	type SendQueryOptions,
} from "@archon/provider-contract";
import type { ProviderLogSink } from "@archon/provider-contract/plugin";
import type { ModelRef } from "@opencode/client";
import { prepareConfig } from "./config";
import { descriptor } from "./descriptor";
import { UnsupportedRuntimeError } from "./diagnose";
import {
	aggregateUsage,
	compileOutputSchema,
	failureFromError,
} from "./events";
import { broadcast, groupOutput, groupSession, memberSessions } from "./group";
import { readMcp } from "./mcp";
import { listChatModels, parseModelRef } from "./model";
import { withService } from "./runtime";

export interface SessionArgs {
	prompt: string;
	cwd: string;
	model: ModelRef;
	options: SendQueryOptions;
	agent?: { key: string; config: AgentDefinition };
	resumeSessionId?: string;
	validate?: ReturnType<typeof compileOutputSchema>;
	beforePrompt?: () => Promise<void>;
	mcp?: Awaited<ReturnType<typeof readMcp>>;
}
export type SessionRunner = (args: SessionArgs) => AsyncGenerator<MessageChunk>;

function failed(cause: unknown, previous?: ResultChunk): ResultChunk {
	const result: ResultChunk = {
		...previous,
		type: "result",
		isError: true,
		failure: failureFromError(cause),
	};
	if (cause instanceof UnsupportedRuntimeError && result.failure)
		result.failure.class = "misconfigured";
	delete result.structuredOutput;
	return result;
}

// NodeConfig is an open JSON record on the wire. A malformed selector
// must never be interpreted as an empty set or absent restriction.
function checkScope(node: SendQueryOptions["nodeConfig"]) {
	if (!node) return;
	for (const field of [
		"allowed_tools",
		"denied_tools",
		"skills",
		"plugins",
	] as const) {
		const list = node[field];
		if (
			list !== undefined &&
			(!Array.isArray(list) ||
				list.some((item) => typeof item !== "string" || !item.trim()))
		)
			throw Error(`Invalid OpenCode node ${field} list.`);
	}
	if (
		node.mcp !== undefined &&
		(typeof node.mcp !== "string" || !node.mcp.trim())
	)
		throw Error("Invalid OpenCode MCP path.");
	if (
		node.agents !== undefined &&
		(!node.agents ||
			typeof node.agents !== "object" ||
			Array.isArray(node.agents) ||
			Object.keys(node.agents).some((key) => !/^[a-zA-Z0-9_-]+$/.test(key)))
	)
		throw Error("Invalid named OpenCode agents.");
}

async function* runAgents(
	run: SessionRunner,
	requests: (SessionArgs & { agent: NonNullable<SessionArgs["agent"]> })[],
	resumed: boolean,
	output?: ReturnType<typeof groupOutput>,
): AsyncGenerator<MessageChunk> {
	const cancel = new AbortController();
	const parent = requests[0].options.abortSignal;
	const signal = parent
		? AbortSignal.any([parent, cancel.signal])
		: cancel.signal;
	const ready = Promise.withResolvers<void>();
	let remaining = requests.length;
	signal.addEventListener("abort", () => ready.resolve(), { once: true });
	async function beforePrompt() {
		if (--remaining === 0) ready.resolve();
		await ready.promise;
		signal.throwIfAborted();
	}
	const messages = broadcast(
		requests[0].options.turnMessages,
		requests.length,
		signal,
	);
	void messages
		?.pump()
		.catch(() => cancel.abort(Error("OpenCode group steering failed.")));
	const states = requests.map((request, i) => ({
		key: request.agent.key,
		stream: run({
			...request,
			beforePrompt,
			options: {
				...request.options,
				abortSignal: signal,
				turnMessages: messages?.queues[i],
			},
		}),
		text: "",
		result: undefined as ResultChunk | undefined,
	}));
	const next = async (i: number) => {
		try {
			return { i, item: await states[i].stream.next() };
		} catch (cause) {
			return {
				i,
				item: { done: false as const, value: failed(cause, states[i].result) },
			};
		}
	};
	const pending = new Map(states.map((_, i) => [i, next(i)]));
	type ToolUpdate = Extract<MessageChunk, { type: "tool_call_update" }>;
	const open = new Map<string, ToolUpdate>();
	let failure: ResultChunk | undefined;
	let sessionId: string | undefined;
	const sessions = new Map<string, string>();
	try {
		while (pending.size && !failure) {
			const { i, item } = await Promise.race(pending.values());
			parent?.throwIfAborted();
			const state = states[i];
			if (item.done) {
				messages?.queues[i].close();
				pending.delete(i);
				if (!state.result)
					failure = failed(new Error("Unexpected end of OpenCode session"));
				continue;
			}
			const chunk = item.value;
			switch (chunk.type) {
				case "agent_message_chunk":
					state.text += chunk.text;
					break;
				case "agent_thought_chunk":
					yield { ...chunk, text: `## ${state.key}\n\n${chunk.text}` };
					break;
				case "session":
					sessions.set(state.key, chunk.sessionId);
					if (!sessionId && sessions.size === states.length) {
						sessionId = groupSession([...sessions]);
						yield { type: "session", sessionId };
					}
					break;
				case "settled":
					break;
				case "result":
					state.result = chunk;
					if (chunk.failure || chunk.isError) failure = chunk;
					break;
				case "tool_call":
				case "tool_call_update": {
					const id = `${state.key}:${chunk.toolCallId}`;
					if (chunk.type === "tool_call")
						open.set(id, {
							type: "tool_call_update",
							toolCallId: id,
							status: "cancelled",
						});
					else open.delete(id);
					yield { ...chunk, toolCallId: id };
					break;
				}
				default:
					yield chunk;
			}
			if (!failure) pending.set(i, next(i));
		}
	} finally {
		cancel.abort();
		if (failure && !parent?.aborted) {
			// A sibling may already have completed a tool or a paid step when another
			// agent fails. Its pending next() owns the first chunk of the drain.
			await Promise.allSettled(
				Array.from(pending, async ([i, waiting]) => {
					const state = states[i];
					if (state.result) return;
					let { item } = await waiting;
					while (!item.done) {
						const chunk = item.value;
						if (chunk.type === "result") {
							state.result = chunk;
							return;
						}
						if (chunk.type === "tool_call_update") {
							const id = `${state.key}:${chunk.toolCallId}`;
							if (open.has(id)) open.set(id, { ...chunk, toolCallId: id });
						}
						item = await state.stream.next();
					}
				}),
			);
		}
		await Promise.allSettled(
			states.map((state) => state.stream.return(undefined)),
		);
	}
	parent?.throwIfAborted();
	yield* open.values();
	const usage = aggregateUsage(states.map((state) => state.result ?? {}));
	const result: ResultChunk = {
		type: "result",
		...usage,
		...(sessionId ? { sessionId } : {}),
		...(resumed
			? { resumed: states.every((state) => state.result?.resumed === true) }
			: {}),
	};
	if (failure) {
		if (failure.sessionNotFound) result.sessionNotFound = true;
		result.failure = failure.failure ?? {
			class: "unknown",
			evidence: "OpenCode agent failed",
		};
		result.isError = true;
	} else {
		const text = states
			.map((state) => `## ${state.key}\n\n${state.text || "(no output)"}`)
			.join("\n\n---\n\n");
		result.text = text;
		const outputs = states.flatMap(({ key, result }) =>
			result?.structuredOutput !== undefined
				? [[key, result.structuredOutput] as const]
				: [],
		);
		const combined = Object.fromEntries(outputs);
		if (
			output &&
			(outputs.length !== states.length || !output.validate(combined))
		) {
			result.failure = {
				class: "schema_unmet",
				evidence: "The combined agent answers did not match the node schema.",
			};
			result.isError = true;
			delete result.text;
		} else {
			if (outputs.length) result.structuredOutput = combined;
			yield { type: "agent_message_chunk", text };
		}
	}
	yield result;
}

// Only install scope may use the native login. The host starts the plugin
// with the request environment, so reject mixed scopes before starting OpenCode.
// https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/provider-contract/src/agent-provider.ts
const listModels: IAgentProvider["listModels"] = async ({
	scope,
	userCredentials,
	userCredentialEnvKeys,
	env,
	signal,
}) => {
	if (scope !== "install") return { state: "unsupported" };
	if (userCredentials?.length || userCredentialEnvKeys?.length)
		return {
			state: "failed",
			reason: "OpenCode model discovery requires native credentials.",
		};
	try {
		signal.throwIfAborted();
		const cwd = process.cwd();
		const config = await prepareConfig({}, undefined, env);
		try {
			return await withService(
				cwd,
				config.env,
				signal,
				async (client) => {
					await config.verifyScope(client, cwd, signal);
					return listChatModels(client, cwd, signal);
				},
				{ retryStartup: true },
			);
		} finally {
			await config.cleanup();
		}
	} catch {
		// Startup and configuration errors can quote tokens or response bodies.
		return {
			state: "failed",
			reason:
				"OpenCode model discovery failed. Check the OpenCode installation and provider configuration.",
		};
	}
};

export function createProvider(
	run: SessionRunner,
	log?: ProviderLogSink,
): IAgentProvider {
	return {
		getType: () => descriptor.id,
		listModels,
		getCapabilities: () => descriptor.capabilities,
		checkCredential: async () => ({ state: "not_checked", source: "native" }),
		async *sendQuery(prompt, cwd, resumeSessionId, options = {}) {
			const signal = options.abortSignal;
			let result: ResultChunk | undefined;
			let configuring = true;
			try {
				signal?.throwIfAborted();
				if (options.execContext?.kind === "container")
					throw Error("OpenCode requires host execution.");
				if (
					options.userCredentials?.length ||
					options.userCredentialEnvKeys?.length
				)
					throw Error(
						"This provider uses OpenCode's native credentials. Remove the Archon user credential binding.",
					);
				const node = options.nodeConfig;
				checkScope(node);
				if (node?.plugins?.length)
					throw Error(
						"OpenCode workflow nodes do not support external plugins.",
					);
				const model = parseModelRef(
					options.model ?? options.assistantConfig?.model,
				);
				const keys = Object.keys(node?.agents ?? {});
				const members = memberSessions(
					resumeSessionId,
					keys,
					options.forkSession,
				);
				let validate: SessionArgs["validate"];
				if (options.outputFormat) {
					const original = options.outputFormat.schema;
					if (original.type !== "object")
						throw Error("OpenCode result tools require a root object schema.");
					// Validate the authored schema before preparation can overwrite a malformed field.
					validate = compileOutputSchema(original);
					const schema = normalizeJsonSchemaForOpenAiStrict(original);
					const issue = findStrictSchemaIssues(schema, "output_format")[0];
					if (issue)
						throw Error(
							"OpenCode requires complete strict object schemas at " +
								issue.schemaPath +
								" (" +
								issue.kind +
								").",
						);
					options = {
						...options,
						outputFormat: { type: "json_schema", schema },
					};
				}
				const output =
					keys.length > 1 && options.outputFormat && validate
						? groupOutput(options.outputFormat.schema, keys, validate)
						: undefined;
				const mcp = await readMcp(node?.mcp, cwd);
				const base = { prompt, cwd, model, options, mcp, validate };
				const agents = Object.entries(node?.agents ?? {}).map(([key, raw]) => {
					const parsed = agentDefinitionSchema.strict().safeParse(raw);
					if (!parsed.success)
						throw Error("Invalid OpenCode agent definition.");
					const config = parsed.data;
					const member = output?.members.get(key);
					return {
						...base,
						model:
							config.model === undefined ? model : parseModelRef(config.model),
						agent: { key, config },
						resumeSessionId: members.get(key),
						validate: member?.validate ?? validate,
						options: member
							? {
									...options,
									outputFormat: {
										type: "json_schema" as const,
										schema: member.schema,
									},
								}
							: options,
					};
				});
				if (agents.length > 1 && !node?.nodeId)
					throw Error("OpenCode multi-agent nodes require a nodeId.");
				configuring = false;
				const session =
					agents.length > 1
						? runAgents(run, agents, Boolean(resumeSessionId), output)
						: run({ ...(agents[0] ?? base), resumeSessionId });
				for await (const chunk of session) {
					signal?.throwIfAborted();
					if (chunk.type === "result") result = chunk;
					else if (chunk.type !== "settled") yield chunk;
				}
				result ??= failed(
					Error("OpenCode session ended before reporting a result."),
				);
			} catch (cause) {
				signal?.throwIfAborted();
				result = failed(cause, result);
				if (result.failure && configuring) {
					result.failure.class = "misconfigured";
					result.errors = [result.failure.evidence];
				}
			}
			signal?.throwIfAborted();
			if (result.failure)
				await log?.({
					level: "warn",
					msg: "OpenCode turn failed",
					bindings: { failureClass: result.failure.class },
				});
			yield result;
			yield { type: "settled" };
		},
	};
}
