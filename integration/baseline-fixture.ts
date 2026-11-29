import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	IAgentProvider,
	MessageChunk,
	SendQueryOptions,
} from "@archon/provider-contract";

export const PARITY_TURN_TIMEOUT_MS = 35_000;

export interface BaselineQuery {
	cwd: string;
	prompt: string;
	options: SendQueryOptions;
	resume?: string;
}

// The unmodified bundled provider runs in its own process so its embedded CLI sees only the fixture environment.
if (import.meta.main) {
	const { ARCHON_BASELINE_ROOT: root, PARITY_RESULT: resultPath } = process.env;
	if (!root)
		throw new Error("Set ARCHON_BASELINE_ROOT to the baseline Archon checkout");
	if (!resultPath)
		throw new Error("Set PARITY_RESULT to the fixture result path");
	const source = join(
		root,
		"packages/providers/src/community/opencode/provider.ts",
	);
	const { OpencodeProvider }: { OpencodeProvider: new () => IAgentProvider } =
		await import(pathToFileURL(source).href);
	const query: BaselineQuery = await Bun.stdin.json();
	const chunks: MessageChunk[] = [];
	for await (const chunk of new OpencodeProvider().sendQuery(
		query.prompt,
		query.cwd,
		query.resume,
		{
			...query.options,
			abortSignal: AbortSignal.timeout(PARITY_TURN_TIMEOUT_MS),
		},
	))
		chunks.push(chunk);
	// Archon's logger owns stdout. Keep this fixture's result on a separate channel.
	await Bun.write(resultPath, JSON.stringify(chunks));
}
