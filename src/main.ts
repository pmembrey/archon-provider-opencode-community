import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { IAgentProvider } from "@archon/provider-contract";
import { serveProvider } from "@archon/provider-contract/plugin";
import pkg from "../package.json";
import { prepareConfig } from "./config";
import { descriptor } from "./descriptor";
import { createProvider } from "./provider";
import { runSession, withService } from "./runtime";

const exec = promisify(execFile);
const diagnose: NonNullable<IAgentProvider["diagnose"]> = async ({
	signal,
}) => {
	signal.throwIfAborted();
	const check = { id: "opencode-runtime", label: "OpenCode CLI" };
	try {
		const { stdout } = await exec("opencode", ["--version"], {
			signal,
			timeout: 10000,
		});
		const version = stdout.trim().replace(/^opencode v?/, "");
		if (Bun.semver.satisfies(version, "2.x"))
			return {
				checks: [
					{
						...check,
						status: "ok",
						message: `OpenCode ${version}, plugin client ${pkg.dependencies["@opencode/client"]}`,
					},
				],
			};
		return {
			checks: [
				{
					...check,
					status: "fail",
					message: "The executable did not report OpenCode V2.",
					remedy: "Put OpenCode 2.3.2 on PATH.",
				},
			],
		};
	} catch {
		signal.throwIfAborted();
		return {
			checks: [
				{
					...check,
					status: "fail",
					message: "Could not run opencode --version.",
					remedy: "Install OpenCode 2.3.2 and add it to PATH.",
				},
			],
		};
	}
};
const listModels: NonNullable<IAgentProvider["listModels"]> = async ({
	signal,
}) => {
	signal.throwIfAborted();
	const cwd = process.cwd();
	const scope = await prepareConfig({});
	try {
		return await withService(cwd, scope.env, signal, async (client) => {
			await scope.verifyScope(client, cwd, signal);
			const { data } = await client.model.list(
				{ location: { directory: cwd }, types: ["chat"] },
				{ signal },
			);
			return {
				models: data
					.map((m) => ({ id: `${m.providerID}/${m.id}`, label: m.name }))
					.sort((a, b) => a.id.localeCompare(b.id)),
			};
		});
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
