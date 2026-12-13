import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type AgentDefinition,
	type SendQueryOptions,
	systemPromptText,
} from "@archon/provider-contract";
import type { OpenCodeClient } from "@opencode/client";
import type { ValidateFunction } from "ajv";
import { STRUCTURED_TOOL } from "./constants";
import { verifyMcp } from "./mcp";
import { openToolBridge } from "./native-tools";
import type { TurnSettings } from "./opencode-plugin";
import pluginSource from "./opencode-plugin.ts" with { type: "text" };

const scopedCapabilities = ["skill", "mcp", "plugin"] as const;
const scopedActions = scopedCapabilities.map((kind) => `${kind}.use`);
const substitution = /\{(?:env|file):[^}]+\}/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasSubstitution(value: string) {
	return value.includes("{env:") || value.includes("{file:");
}

// One predicate filters every copied rule list (`policies` and `permissions`).
// A trailing allow-shaped rule that could match a default denial drops out of
// the copy (the legacy `skill:`/`mcp:`/`plugin:` integration umbrella in any
// spelling, wildcard or unqualified `mcp.use`, and undeclared `skill.use`),
// and a rule hiding a scoped grant behind a substitution rejects the whole
// overlay. Unprefixed `integration.use` rules are preserved: OpenCode uses
// them for integrations and accounts, which the workflow does not deny.
// Restrictive deny/ask rules and rules that cannot re-open a scoped denial
// (provider settings such as `provider.use`, per-tool rules such as `read`)
// stay authoritative as copied.
function copiedGrants(
	rules: unknown[],
	allowedSkills: Set<string>,
	directory: string,
) {
	return rules.filter((rule) => {
		if (
			!isRecord(rule) ||
			typeof rule.action !== "string" ||
			typeof rule.effect !== "string" ||
			typeof rule.resource !== "string"
		)
			throw new Error(
				"Cannot extend OPENCODE_CONFIG_CONTENT: expected an inline rule with action, effect and resource",
			);
		const { action, effect, resource } = rule;
		checkScopeFields(rule, ["action", "effect", "resource"]);
		// A literal restrictive effect is kept as-is, exactly like a deny,
		// whatever the action and resource resolve to natively: both are
		// prompting/denying answers that cannot re-open the scoped denials
		// the workflow installs.
		if (effect === "deny" || effect === "ask") return true;
		// V2 also accepts the V1-style integration.use resource prefixes.
		const grant =
			action === "integration.use"
				? scopedCapabilities.find((kind) => resource.startsWith(`${kind}:`))
				: undefined;
		const grantAction = grant ? `${grant}.use` : action;
		const grantResource = grant ? resource.slice(grant.length + 1) : resource;
		// Native substitutions run after the overlay is built, so an
		// unresolved selector could turn an apparent unrelated rule into a
		// capability grant.
		const dynamicAction = couldResolveTo(grantAction, [
			...scopedActions,
			"integration.use",
		]);
		// An unresolved effect is only suspicious for rules that can address
		// a scoped capability. An unprefixed `integration.use` rule addresses
		// an integration or account under its native spelling; its effect may
		// stay a native substitution until the overlay is built. Legacy
		// `skill:`/`mcp:`/`plugin:` prefixes were rewritten above and stay
		// scoped.
		const dynamicGrant =
			scopedActions.includes(grantAction) && couldResolveTo(effect, ["allow"]);
		const prefix = resource.split(substitution, 1)[0];
		const dynamicLegacyPrefix =
			grantAction === "integration.use" &&
			prefix !== resource &&
			scopedCapabilities.some((kind) => `${kind}:`.startsWith(prefix));
		if (dynamicAction || dynamicGrant || dynamicLegacyPrefix)
			throw new Error(
				"Cannot extend OPENCODE_CONFIG_CONTENT: inline policy substitutions make the workflow capability scope ambiguous",
			);
		if (effect !== "allow") return true;
		// An unprefixed `integration.use` grant addresses an integration or
		// account, not the workflow capability scope, and re-opens nothing.
		// It stays authoritative. Legacy `skill:`/`mcp:`/`plugin:` resource
		// prefixes were rewritten above and filtered like the direct scoped
		// rules that trail the default denials.
		if (grantAction === "integration.use") return true;
		if (grantAction === "plugin.use") return grantResource === directory;
		if (grantAction === "mcp.use") return false;
		if (grantAction === "skill.use") return allowedSkills.has(grantResource);
		return true;
	});
}

// Match only fixed text around native substitutions, without reading their values.
function couldResolveTo(value: string, names: readonly string[]) {
	const parts = value.split(substitution);
	if (parts.length < 2) return false;
	return names.some((name) => {
		if (!name.startsWith(parts[0]) || !name.endsWith(parts[parts.length - 1]))
			return false;
		let offset = 0;
		for (const part of parts) {
			const index = name.indexOf(part, offset);
			if (index < 0) return false;
			offset = index + part.length;
		}
		return true;
	});
}

function checkScopeFields(config: Record<string, unknown>, fields: string[]) {
	if (Object.keys(config).some((key) => couldResolveTo(key, fields)))
		throw new Error(
			"Cannot extend OPENCODE_CONFIG_CONTENT: inline policy or config substitutions can shadow a scope field",
		);
}

function inheritedOverlay(value: string | undefined): Record<string, unknown> {
	if (!value) return {};
	try {
		const overlay: unknown = Bun.JSONC.parse(value);
		if (
			isRecord(overlay) &&
			(overlay.policies === undefined || Array.isArray(overlay.policies)) &&
			(overlay.permissions === undefined ||
				Array.isArray(overlay.permissions)) &&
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
	mcp: Record<string, unknown> = {},
	validate?: ValidateFunction,
) {
	const inherited = inheritedOverlay(parentEnv.OPENCODE_CONFIG_CONTENT);
	checkScopeFields(inherited, [
		"policies",
		"permissions",
		"plugins",
		"agents",
		"experimental",
		"mcp",
	]);
	if (isRecord(inherited.experimental))
		checkScopeFields(inherited.experimental, ["policies", "permissions"]);
	const token = randomUUID();
	const agent = named && `archon-${token}`;
	const definition = named?.[1];
	const node = options.nodeConfig;
	const allowedSkills = new Set([
		...(node?.skills ?? []),
		...(definition?.skills ?? []),
	]);
	const servers = Object.keys(mcp);
	if (servers.length && inherited.mcp !== undefined) {
		if (!isRecord(inherited.mcp))
			throw Error("Invalid inline MCP configuration");
		checkScopeFields(inherited.mcp, ["servers"]);
		if (inherited.mcp.servers !== undefined) {
			if (!isRecord(inherited.mcp.servers))
				throw Error("Invalid inline MCP server list");
			checkScopeFields(inherited.mcp.servers, servers);
			const ambient = inherited.mcp.servers;
			if (servers.some((name) => Object.hasOwn(ambient, name)))
				throw Error("An inline MCP server conflicts with the workflow.");
		}
	}
	for (const skill of allowedSkills) {
		if (!skill || /[?*\\]/u.test(skill) || hasSubstitution(skill))
			throw new Error("OpenCode agent skills must be exact native skill IDs");
	}
	const toolName = (name: string) => {
		if (!/^[a-zA-Z0-9_.-]+$/.test(name))
			throw Error(
				"An OpenCode tool permission requires an exact name and cannot contain config substitutions",
			);
		return nativeTool(name.toLowerCase());
	};
	const allowed = node?.allowed_tools?.map(toolName);
	const enabled = definition?.tools?.map(toolName) ?? [];
	const disabled = [
		...(node?.denied_tools ?? []),
		...(definition?.disallowedTools ?? []),
	].map(toolName);
	if (
		options.nativeTools?.some(
			(tool) =>
				disabled.includes(tool.name.toLowerCase()) ||
				(allowed && !allowed.includes(tool.name.toLowerCase())),
		)
	)
		throw Error(
			"A declared Archon tool conflicts with this node's tool restrictions.",
		);
	const system =
		options.systemPrompt === undefined
			? options.appendSystemPrompt
			: systemPromptText(options.systemPrompt);
	const settings: TurnSettings = {
		token,
		allowed,
		disabled,
		tool: STRUCTURED_TOOL,
		schema: options.outputFormat?.schema,
		system,
		replaceSystem: options.systemPrompt !== undefined,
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
	let bridge: ReturnType<typeof openToolBridge> | undefined;
	const cleanup = async () => {
		try {
			await bridge?.close();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	};
	try {
		const checkResult = node?.nodeId && settings.schema ? validate : undefined;
		if (options.nativeTools?.length || checkResult) {
			bridge = openToolBridge(
				directory,
				options.nativeTools ?? [],
				options.abortSignal,
				node?.agents && Object.keys(node.agents).length > 1
					? named?.[0]
					: undefined,
				checkResult,
			);
			settings.native = bridge.settings;
		}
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
		// OpenCode 2.3.2 ignores experimental.permissions. Copy only the
		// native top-level list into the active tool rules; the experimental
		// channel stays inert inside `experimental` instead of taking effect
		// as top-level tool rules.
		const originalPermissions: unknown[] = Array.isArray(inherited.permissions)
			? inherited.permissions
			: [];
		const policies = [
			...scopedActions.map((action) => ({
				action,
				resource: "*",
				effect: "deny",
			})),
			...servers.map((resource) => ({
				action: "mcp.use",
				resource,
				effect: "allow",
			})),
			...Array.from(allowedSkills, (resource) => ({
				action: "skill.use",
				resource,
				effect: "allow",
			})),
			{ action: "plugin.use", resource: directory, effect: "allow" },
			...copiedGrants(originalPolicies, allowedSkills, directory),
		];
		const permissions = copiedGrants(
			originalPermissions,
			allowedSkills,
			directory,
		);
		const agents = isRecord(inherited.agents) ? inherited.agents : {};
		if (agent && definition) {
			const agentPermissions = disabled.map((action) => ({
				action,
				resource: "*",
				effect: "deny",
			}));
			agents[agent] = {
				mode: "primary",
				steps: definition.maxTurns,
				permissions: agentPermissions,
			};
		}
		// Copying the top-level permission channel unfiltered could re-open
		// the default denials exactly like a trailing copied policy: the
		// explicit `permissions` key placed after `...inherited` overrides the
		// copied top-level list. The experimental channel is cleared instead
		// of spreading back, keeping its entries out of the active tool rules.
		const overlay = {
			...inherited,
			...(servers.length ? { mcp: { servers: mcp } } : {}),
			...(Array.isArray(inherited.permissions) ? { permissions } : {}),
			...(Array.isArray(experimental.policies) ||
			Array.isArray(experimental.permissions)
				? {
						experimental: {
							...experimental,
							policies: [],
							permissions: [],
						},
					}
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
			bindSession: bridge?.bindSession,
			async verifyScope(
				client: OpenCodeClient,
				cwd: string,
				signal?: AbortSignal,
			) {
				const input = { location: { directory: cwd } };
				await waitForScopePlugin(client, cwd, directory, signal);
				const [skills] = await Promise.all([
					client.skill.list(input, { signal }),
					verifyMcp(client, cwd, servers, signal),
				]);
				if (
					!Array.isArray(skills.data) ||
					skills.data.length !== allowedSkills.size ||
					new Set(skills.data.map((skill) => skill.id)).size !==
						allowedSkills.size ||
					skills.data.some((skill) => !allowedSkills.has(skill.id))
				)
					throw new Error(
						"OpenCode could not resolve the exact agent skill set. Verify the native skill IDs and skill.use policy.",
					);
			},
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}
