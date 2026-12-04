import {
	ClientError,
	type ModelRef,
	type OpenCodeClient,
} from "@opencode/client";

// Only the first slash separates the backend. Native model IDs can contain more.
export const modelRefPattern = /^\s*([^/\s][^/]*)\/\s*(\S[\s\S]*)$/u;

export function parseModelRef(value: unknown): ModelRef {
	const parts = typeof value === "string" && modelRefPattern.exec(value);
	if (!parts)
		throw new Error("OpenCode requires a model in backend/model format.");
	return { providerID: parts[1].trimEnd(), id: parts[2].trimEnd() };
}

// The advertised ID is `providerID/nativeID` and must parse back to the same
// two values. Padding or a slash in the provider changes what selecting the
// entry resolves to, so an entry that cannot round-trip is not representable.
function roundTrips(providerID: string, id: string): boolean {
	try {
		const parsed = parseModelRef(`${providerID}/${id}`);
		return parsed.providerID === providerID && parsed.id === id;
	} catch {
		return false;
	}
}

export async function listChatModels(
	client: OpenCodeClient,
	cwd: string,
	signal: AbortSignal,
) {
	const response = await client.model
		.list({ location: { directory: cwd }, types: ["chat"] }, { signal })
		.catch((error: unknown) => {
			signal.throwIfAborted();
			// The SDK's message can quote malformed JSON or the service's response body.
			const detail = error instanceof ClientError ? ` (${error.reason})` : "";
			throw new Error(`OpenCode could not read the model catalog${detail}`);
		});
	const data = response?.data;
	if (
		!Array.isArray(data) ||
		data.some(
			(m) =>
				!m ||
				typeof m.providerID !== "string" ||
				m.providerID.trim().length === 0 ||
				typeof m.id !== "string" ||
				m.id.trim().length === 0 ||
				typeof m.name !== "string" ||
				m.name.trim().length === 0 ||
				!roundTrips(m.providerID, m.id),
		)
	)
		throw new Error("OpenCode returned an invalid model catalog");
	return {
		models: data
			.map((m) => ({ id: `${m.providerID}/${m.id}`, label: m.name }))
			.sort((a, b) => a.id.localeCompare(b.id)),
	};
}
