import {
	createTurnMessageQueue,
	type SendQueryOptions,
} from "@archon/provider-contract";
import { compileOutputSchema } from "./events";

const prefix = "ocg1.";
export function groupSession(entries: [string, string][]) {
	return (
		prefix +
		Buffer.from(
			JSON.stringify(
				Object.fromEntries(
					entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				),
			),
		).toString("base64url")
	);
}

export function memberSessions(
	id: string | undefined,
	keys: string[],
	fork: boolean | undefined,
): Map<string, string> {
	if (!id) return new Map();
	if (!id.startsWith(prefix)) {
		// Archon forks a predecessor by default. Give each member an independent
		// copy. An explicit in-place resume cannot acquire two owners.
		if (keys.length > 1 && fork === true)
			return new Map(keys.map((key) => [key, id]));
		if (keys.length > 1 && fork === false)
			throw Error("Cannot resume one OpenCode session in place as a group.");
		return new Map();
	}
	const invalid = new Error(
		"OpenCode group resume requires the same named agents and a valid group session.",
	);
	let value: unknown;
	try {
		value = JSON.parse(
			Buffer.from(id.slice(prefix.length), "base64url").toString(),
		);
	} catch {
		throw invalid;
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		keys.length < 2
	)
		throw invalid;
	const sessions = new Map<string, string>();
	for (const [key, session] of Object.entries(value)) {
		if (
			!keys.includes(key) ||
			typeof session !== "string" ||
			!session ||
			session.startsWith(prefix)
		)
			throw invalid;
		sessions.set(key, session);
	}
	if (
		groupSession([...sessions]) !== id ||
		sessions.size !== keys.length ||
		new Set(sessions.values()).size !== keys.length
	)
		throw invalid;
	return sessions;
}

// Archon validates the complete node against output_format after all agents finish.
export function groupOutput(
	schema: Record<string, unknown>,
	keys: string[],
	validate: ReturnType<typeof compileOutputSchema>,
) {
	const properties = schema.properties;
	if (
		schema.type !== "object" ||
		!properties ||
		typeof properties !== "object" ||
		Array.isArray(properties) ||
		Object.keys(properties).length !== keys.length ||
		keys.some((key) => !Object.hasOwn(properties, key))
	)
		throw Error(
			"Multi-agent output_format must declare one object property per named agent.",
		);
	const members = new Map<
		string,
		{
			schema: Record<string, unknown>;
			validate: ReturnType<typeof compileOutputSchema>;
		}
	>();
	for (const [key, member] of Object.entries(properties)) {
		if (
			!member ||
			typeof member !== "object" ||
			Array.isArray(member) ||
			member.type !== "object"
		)
			throw Error("Each agent requires an object schema.");
		const child = { ...member };
		for (const field of ["$schema", "$defs", "definitions"])
			if (schema[field] !== undefined && child[field] === undefined)
				child[field] = schema[field];
		members.set(key, { schema: child, validate: compileOutputSchema(child) });
	}
	return { members, validate };
}

// An Archon turn message queue has one consumer. Each active member must receive its own copy.
export function broadcast(
	source: SendQueryOptions["turnMessages"],
	count: number,
	signal: AbortSignal,
) {
	if (!source) return;
	const queues = Array.from({ length: count }, () => createTurnMessageQueue());
	const iterator = source[Symbol.asyncIterator]();
	const close = () => {
		for (const queue of queues) queue.close();
	};
	const stop = () => {
		close();
		void iterator.return?.().catch(() => {});
	};
	signal.addEventListener("abort", stop, { once: true });
	const pump = async () => {
		try {
			while (!signal.aborted) {
				const item = await iterator.next();
				if (item.done || signal.aborted) break;
				for (const queue of queues) queue.push(item.value);
			}
		} finally {
			close();
			signal.removeEventListener("abort", stop);
		}
	};
	return { queues, pump };
}
