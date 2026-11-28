import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	AgentDefinition,
	SendQueryOptions,
} from "@archon/provider-contract";
import type { OpenCodeClient } from "@opencode/client";
import { STRUCTURED_TOOL } from "./constants";
import type { TurnSettings } from "./opencode-plugin";
import pluginSource from "./opencode-plugin.ts" with { type: "text" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function inheritedOverlay(value: string | undefined): Record<string, unknown> {
	if (!value) return {};
	try {
		const overlay: unknown = Bun.JSONC.parse(value);
		if (
			isRecord(overlay) &&
			(overlay.policies === undefined || Array.isArray(overlay.policies)) &&
			(overlay.plugins === undefined || Array.isArray(overlay.plugins)) &&
			(overlay.agents === undefined || isRecord(overlay.agents))
		)
			return overlay;
	} catch {
		/* The parser error can quote native credential values. */
	}
	throw new Error(
		"Cannot extend OPENCODE_CONFIG_CONTENT: expected a JSONC configuration object with valid policies, plugins, and agents",
	);
}

function nativeTool(name: string): string {
	if (name === "bash") return "shell";
	if (name === "task") return "subagent";
	if (name === "apply_patch") return "patch";
	return name;
}

async function waitForScopePlugin(
	client: OpenCodeClient,
	cwd: string,
	directory: string,
	signal?: AbortSignal,
) {
	// V2 publishes a plugin inventory snapshot after an activation batch. The
	// first catalog read can precede that snapshot, even on a healthy location.
	const deadline = AbortSignal.timeout(5000);
	const readiness = signal ? AbortSignal.any([signal, deadline]) : deadline;
	try {
		for (;;) {
			readiness.throwIfAborted();
			const { data } = await client.plugin.list(
				{ location: { directory: cwd } },
				{ signal: readiness },
			);
			const external = data.filter(
				(plugin) => plugin.source.type !== "builtin",
			);
			const bridge = external.find(
				(plugin) =>
					plugin.source.type === "local" && plugin.source.path === directory,
			);
			if (external.some((plugin) => plugin !== bridge))
				throw new Error(
					"OpenCode native plugin.use policy permits an undeclared workflow plugin.",
				);
			if (bridge?.state.status === "failed")
				throw new Error(
					"The Archon OpenCode plugin failed to activate. Check plugin.use policy and the OpenCode plugin log.",
				);
			if (bridge?.state.status === "active") return;
			await delay(25, undefined, { signal: readiness });
		}
	} catch (error) {
		signal?.throwIfAborted();
		if (deadline.aborted)
			throw new Error(
				"The Archon OpenCode plugin did not become active within five seconds. Check plugin.use policy and the OpenCode plugin log.",
			);
		throw error;
	}
}

export async function prepareConfig(
	options: SendQueryOptions,
	named?: readonly [string, AgentDefinition],
	parentEnv: NodeJS.ProcessEnv = process.env,
) {
	const inherited = inheritedOverlay(parentEnv.OPENCODE_CONFIG_CONTENT);
	const token = randomUUID();
	const agent = named && `archon-${token}`;
	const definition = named?.[1];
	const allowedSkills = new Set(definition?.skills ?? []);
	for (const skill of allowedSkills) {
		if (
			!skill ||
			/[?*\\]/u.test(skill) ||
			skill.includes("{env:") ||
			skill.includes("{file:")
		)
			throw new Error("OpenCode agent skills must be exact native skill IDs");
	}
	const enabled = definition?.tools?.map(nativeTool) ?? [];
	const disabled = definition?.disallowedTools?.map(nativeTool) ?? [];
	for (const tool of disabled) {
		if (tool.includes("{env:") || tool.includes("{file:"))
			throw new Error(
				"An OpenCode tool permission cannot contain config substitutions",
			);
	}
	const selectedSystem =
		options.systemPrompt ??
		options.nodeConfig?.systemPrompt ??
		options.appendSystemPrompt;
	const settings: TurnSettings = {
		token,
		tool: STRUCTURED_TOOL,
		schema: options.outputFormat?.schema,
		system: Array.isArray(selectedSystem)
			? selectedSystem.join("\n")
			: selectedSystem,
		...(agent && definition
			? {
					agent: {
						id: agent,
						description: definition.description,
						prompt: definition.prompt,
						enabled,
						disabled,
					},
				}
			: {}),
	};
	const directory = await mkdtemp(
		join(await realpath(tmpdir()), "archon-opencode-"),
	);
	const cleanup = () => rm(directory, { recursive: true, force: true });
	try {
		// JSON config interpolates {env:...} and {file:...}. Keep turn-provided schema
		// and instructions in a private data file so OpenCode cannot expand literals.
		const settingsFile = join(directory, "turn.json");
		// TypeScript resolves the module declaration even when Bun selects its text loader.
		const embedded: unknown = pluginSource;
		if (typeof embedded !== "string")
			throw new Error("Missing embedded OpenCode plugin source");
		await Promise.all([
			writeFile(settingsFile, JSON.stringify(settings), { mode: 0o600 }),
			writeFile(join(directory, "index.ts"), embedded),
			writeFile(
				join(directory, "package.json"),
				JSON.stringify({
					name: "archon-workflow-turn",
					type: "module",
					exports: "./index.ts",
				}),
			),
		]);
		// Within a native document the last matching rule wins. Keep operator
		// denials authoritative over requests for a declared skill or our bridge.
		const experimental = isRecord(inherited.experimental)
			? inherited.experimental
			: {};
		const originalPolicies: unknown[] = [
			...(Array.isArray(experimental.policies) ? experimental.policies : []),
			...(Array.isArray(inherited.policies) ? inherited.policies : []),
		];
		const policies = [
			...["skill.use", "mcp.use", "plugin.use"].map((action) => ({
				action,
				resource: "*",
				effect: "deny",
			})),
			...Array.from(allowedSkills, (resource) => ({
				action: "skill.use",
				resource,
				effect: "allow",
			})),
			{ action: "plugin.use", resource: directory, effect: "allow" },
			...originalPolicies.filter((rule) => {
				if (
					!isRecord(rule) ||
					rule.effect !== "allow" ||
					typeof rule.resource !== "string"
				)
					return true;
				// V2 also accepts the V1-style integration.use resource prefixes.
				const legacy =
					rule.action === "integration.use"
						? /^(plugin|skill|mcp):(.*)$/u.exec(rule.resource)
						: null;
				const action = legacy ? `${legacy[1]}.use` : rule.action;
				const resource = legacy ? legacy[2] : rule.resource;
				if (action === "plugin.use") return resource === directory;
				if (action === "mcp.use") return false;
				if (action === "skill.use") return allowedSkills.has(resource);
				return true;
			}),
		];
		const agents = isRecord(inherited.agents) ? inherited.agents : {};
		if (agent && definition) {
			const permissions = disabled.map((action) => ({
				action,
				resource: "*",
				effect: "deny",
			}));
			agents[agent] = {
				mode: "primary",
				steps: definition.maxTurns,
				permissions,
			};
		}
		const overlay = {
			...inherited,
			...(Array.isArray(experimental.policies)
				? { experimental: { ...experimental, policies: [] } }
				: {}),
			agents,
			policies,
			plugins: [
				...(Array.isArray(inherited.plugins) ? inherited.plugins : []),
				{ package: directory, options: { settings: settingsFile } },
			],
		};
		return {
			agent,
			env: { ...parentEnv, OPENCODE_CONFIG_CONTENT: JSON.stringify(overlay) },
			metadata: { archonTurn: token },
			cleanup,
			async verifyScope(
				client: OpenCodeClient,
				cwd: string,
				signal?: AbortSignal,
			) {
				const input = { location: { directory: cwd } };
				await waitForScopePlugin(client, cwd, directory, signal);
				const [skills, mcp] = await Promise.all([
					client.skill.list(input, { signal }),
					client.mcp.list(input, { signal }),
				]);
				if (
					skills.data.length !== allowedSkills.size ||
					skills.data.some((skill) => !allowedSkills.has(skill.id))
				)
					throw new Error(
						"OpenCode could not resolve the exact agent skill set. Verify the native skill IDs and skill.use policy.",
					);
				if (mcp.data.length)
					throw new Error(
						"OpenCode native policy permits undeclared workflow capabilities. Check plugin.use, skill.use and mcp.use policies.",
					);
			},
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}
