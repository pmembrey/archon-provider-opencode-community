import {
	type AgentDefinition,
	agentDefinitionSchema,
	type IAgentProvider,
	type MessageChunk,
	type ResultChunk,
	type SendQueryOptions,
} from "@archon/provider-contract";
import type { ProviderLogSink } from "@archon/provider-contract/plugin";
import { descriptor } from "./descriptor";
import { aggregateUsage, failureFromError } from "./events";

export interface SessionArgs {
	prompt: string;
	cwd: string;
	model: string;
	options: SendQueryOptions;
	agent?: { key: string; config: AgentDefinition };
	resumeSessionId?: string;
}
export type SessionRunner = (args: SessionArgs) => AsyncGenerator<MessageChunk>;

function modelRef(value: unknown): string {
	if (typeof value === "string") {
		const slash = value.indexOf("/");
		const provider = value.slice(0, slash).trim();
		const model = value.slice(slash + 1).trim();
		if (slash > 0 && provider && model) return `${provider}/${model}`;
	}
	throw Error("OpenCode requires a model in backend/model format.");
}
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
	const open = new Set<string>();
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
					if (chunk.type === "tool_call") open.add(id);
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
			// A sibling interrupted after a paid step can still report that usage while unwinding.
			await Promise.allSettled(
				states.map(async (state, i) => {
					if (state.result) return;
					const first = await pending.get(i);
					if (first && !first.item.done && first.item.value.type === "result")
						state.result = first.item.value;
					if (!state.result) {
						for await (const chunk of state.stream)
							if (chunk.type === "result") state.result = chunk;
					}
				}),
			);
		}
		await Promise.allSettled(
			states.map((state) => state.stream.return(undefined)),
		);
	}
	parent?.throwIfAborted();
	for (const toolCallId of open)
		yield { type: "tool_call_update", toolCallId, status: "cancelled" };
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
				const node = options.nodeConfig;
				if (node?.mcp || node?.skills?.length || node?.plugins?.length)
					throw Error(
						"OpenCode workflow nodes do not support named MCP servers, skills or plugins.",
					);
				const model = modelRef(options.model ?? options.assistantConfig?.model);
				const base = { prompt, cwd, model, options };
				const agents = Object.entries(node?.agents ?? {}).map(([key, raw]) => {
					const config = agentDefinitionSchema.parse(raw);
					return {
						...base,
						model: modelRef(config.model ?? model),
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
