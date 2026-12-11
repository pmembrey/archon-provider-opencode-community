import {
	type AgentDefinition,
	agentDefinitionSchema,
	type IAgentProvider,
	type MessageChunk,
	type ResultChunk,
	type SendQueryOptions,
} from "@archon/provider-contract";
import type { ProviderLogSink } from "@archon/provider-contract/plugin";
import type { ModelRef } from "@opencode/client";
import { descriptor } from "./descriptor";
import { aggregateUsage, failureFromError } from "./events";
import { parseModelRef } from "./model";

export interface SessionArgs {
	prompt: string;
	cwd: string;
	model: ModelRef;
	options: SendQueryOptions;
	agent?: { key: string; config: AgentDefinition };
	resumeSessionId?: string;
}
export type SessionRunner = (args: SessionArgs) => AsyncGenerator<MessageChunk>;

function failed(cause: unknown, previous?: ResultChunk): ResultChunk {
	const result: ResultChunk = {
		...previous,
		type: "result",
		isError: true,
		failure: failureFromError(cause),
	};
	delete result.structuredOutput;
	return result;
}

async function* runAgents(
	run: SessionRunner,
	requests: (SessionArgs & { agent: NonNullable<SessionArgs["agent"]> })[],
	resumed: boolean,
): AsyncGenerator<MessageChunk> {
	const cancel = new AbortController();
	const parent = requests[0].options.abortSignal;
	const signal = parent
		? AbortSignal.any([parent, cancel.signal])
		: cancel.signal;
	const states = requests.map((request) => ({
		key: request.agent.key,
		stream: run({
			...request,
			options: { ...request.options, abortSignal: signal },
		}),
		text: "",
		thought: "",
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
	try {
		while (pending.size && !failure) {
			const { i, item } = await Promise.race(pending.values());
			parent?.throwIfAborted();
			const state = states[i];
			if (item.done) {
				pending.delete(i);
				if (!state.result)
					failure = failed("Unexpected end of OpenCode session");
				continue;
			}
			const chunk = item.value;
			switch (chunk.type) {
				case "agent_message_chunk":
					state.text += chunk.text;
					break;
				case "agent_thought_chunk":
					state.thought += chunk.text;
					break;
				case "session":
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
		...(resumed ? { resumed: false } : {}),
	};
	if (failure) {
		result.failure = failure.failure ?? {
			class: "unknown",
			evidence: "OpenCode agent failed",
		};
		result.isError = true;
	} else {
		const text = states
			.map((state) =>
				[
					`## ${state.key}`,
					...(state.thought
						? [`<thinking>\n${state.thought}\n</thinking>`]
						: []),
					state.text || "(no output)",
				].join("\n\n"),
			)
			.join("\n\n---\n\n");
		yield { type: "agent_message_chunk", text };
		const outputs = states.flatMap(({ key, result }) =>
			result?.structuredOutput !== undefined
				? [[key, result.structuredOutput] as const]
				: [],
		);
		if (outputs.length) result.structuredOutput = Object.fromEntries(outputs);
	}
	yield result;
}

export function createProvider(
	run: SessionRunner,
	log?: ProviderLogSink,
): IAgentProvider {
	return {
		getType: () => descriptor.id,
		getCapabilities: () => descriptor.capabilities,
		checkCredential: async () => ({ state: "not_checked", source: "native" }),
		async *sendQuery(prompt, cwd, resumeSessionId, options = {}) {
			const signal = options.abortSignal;
			let result: ResultChunk | undefined;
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
				if (node?.mcp || node?.skills?.length || node?.plugins?.length)
					throw Error(
						"OpenCode workflow nodes do not support named MCP servers, skills or plugins.",
					);
				const model = parseModelRef(
					options.model ?? options.assistantConfig?.model,
				);
				const base = { prompt, cwd, model, options };
				const agents = Object.entries(node?.agents ?? {}).map(([key, raw]) => {
					const config = agentDefinitionSchema.parse(raw);
					return {
						...base,
						model:
							config.model === undefined ? model : parseModelRef(config.model),
						agent: { key, config },
					};
				});
				if (agents.length > 1 && !node?.nodeId)
					throw Error("OpenCode multi-agent nodes require a nodeId.");
				const session =
					agents.length > 1
						? runAgents(run, agents, Boolean(resumeSessionId))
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
