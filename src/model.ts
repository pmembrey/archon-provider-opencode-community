import {
	type ProviderModelList,
	reportedCostUsd,
} from "@archon/provider-contract";
import { clampEffort, isEffortRung } from "@archon/provider-contract/effort";
import {
	ClientError,
	type ModelInfo,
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
export function isRepresentableModel(model: ModelRef): boolean {
	if (typeof model?.providerID !== "string" || typeof model.id !== "string")
		return false;
	const { providerID, id } = model;
	try {
		const parsed = parseModelRef(`${providerID}/${id}`);
		return parsed.providerID === providerID && parsed.id === id;
	} catch {
		return false;
	}
}

async function readChatModels(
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
				!isRepresentableModel(m) ||
				typeof m.name !== "string" ||
				m.name.trim().length === 0,
		)
	)
		throw new Error("OpenCode returned an invalid model catalog");

	return data;
}

// Both tested V2 releases expose reasoning controls as resolved variants,
// not a reasoning flag. Details can represent only a single untiered rate.
// https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/variant.ts
function catalogEntry(m: ModelInfo): ProviderModelList["models"][number] {
	const entry = { id: `${m.providerID}/${m.id}`, label: m.name };
	const contextWindow = m.limit?.context;
	if (
		!Number.isSafeInteger(contextWindow) ||
		contextWindow <= 0 ||
		!Array.isArray(m.cost) ||
		!Array.isArray(m.variants) ||
		m.variants.some((v) => typeof v?.id !== "string" || !v.id.trim())
	)
		return entry;
	const base = m.cost.filter((rate) => rate && rate.tier === undefined);
	if (base.length !== 1) return entry;
	const input = reportedCostUsd(base[0].input);
	const output = reportedCostUsd(base[0].output);
	if (input === undefined || output === undefined) return entry;
	return {
		...entry,
		details: {
			provider: m.providerID,
			modelId: m.id,
			reasoning: m.variants.some(
				(v) => isEffortRung(v.id) || v.id === "thinking",
			),
			contextWindow,
			cost: { input, output },
		},
	};
}

export async function listChatModels(
	client: OpenCodeClient,
	cwd: string,
	signal: AbortSignal,
) {
	const data = await readChatModels(client, cwd, signal);
	return {
		models: data.map(catalogEntry).sort((a, b) => a.id.localeCompare(b.id)),
	};
}

export class EffortConfigurationError extends Error {}

// Resolve against the catalog for this project and the agent's actual model.
// OpenCode supplies each variant's provider-specific settings, headers and body.
export async function modelWithEffort(
	client: OpenCodeClient,
	cwd: string,
	model: ModelRef,
	effort: unknown,
	signal: AbortSignal,
): Promise<ModelRef> {
	if (!isEffortRung(effort))
		throw new EffortConfigurationError("Invalid Archon effort level.");
	const models = await readChatModels(client, cwd, signal);
	const matches = models.filter(
		(m) => m.providerID === model.providerID && m.id === model.id,
	);
	const name = `${model.providerID}/${model.id}`;
	if (matches.length !== 1)
		throw new EffortConfigurationError(
			`OpenCode could not resolve a unique catalog entry for ${name} to apply effort.`,
		);
	const variants = matches[0].variants;
	if (
		!Array.isArray(variants) ||
		variants.some((v) => typeof v?.id !== "string" || !v.id.trim())
	)
		throw new Error("OpenCode returned an invalid model variant catalog");
	const ids = variants.map((v) => v.id);
	if (new Set(ids).size !== ids.length)
		throw new Error("OpenCode returned duplicate model variant IDs");
	const variant =
		clampEffort(effort, ids.filter(isEffortRung)) ??
		(ids.includes("thinking") ? "thinking" : undefined);
	if (!variant)
		throw new EffortConfigurationError(
			`OpenCode model ${name} has no reasoning variant for Archon effort '${effort}'. Choose a model with effort variants or omit effort.`,
		);
	return { ...model, variant };
}
