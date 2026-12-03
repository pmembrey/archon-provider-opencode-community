import type { IAgentProvider } from "@archon/provider-contract";
import { serveProvider } from "@archon/provider-contract/plugin";
import { prepareConfig } from "./config";
import { descriptor } from "./descriptor";
import { createDiagnose } from "./diagnose";
import { listChatModels } from "./model";
import { createProvider } from "./provider";
import { runSession, withService } from "./runtime";

const diagnose = createDiagnose();
const listModels: NonNullable<IAgentProvider["listModels"]> = async ({
	signal,
}) => {
	signal.throwIfAborted();
	const cwd = process.cwd();
	const scope = await prepareConfig({});
	try {
		return await withService(
			cwd,
			scope.env,
			signal,
			async (client) => {
				await scope.verifyScope(client, cwd, signal);
				return listChatModels(client, cwd, signal);
			},
			{ retryStartup: true },
		);
	} finally {
		await scope.cleanup();
	}
};

await serveProvider({
	descriptor,
	create: (log) => ({
		...createProvider(runSession, log),
		diagnose,
		listModels,
	}),
});
