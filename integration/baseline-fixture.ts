import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	IAgentProvider,
	MessageChunk,
	SendQueryOptions,
} from "@archon/provider-contract";

export interface BaselineQuery {
	cwd: string;
	prompt: string;
	options: SendQueryOptions;
	resume?: string;
}

// The unmodified bundled provider runs in its own process so its embedded CLI sees only the fixture environment.
if (import.meta.main) {
	const source = join(
		process.env.ARCHON_BASELINE_ROOT!,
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
			abortSignal: AbortSignal.timeout(35_000),
		},
	))
		chunks.push(chunk);
	// Archon's logger owns stdout. Keep this fixture's result on a separate channel.
	await Bun.write(process.env.PARITY_RESULT!, JSON.stringify(chunks));
}
