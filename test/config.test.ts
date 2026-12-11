import { expect, test } from "bun:test";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SendQueryOptions } from "@archon/provider-contract";
import { OpenCode } from "@opencode/client";
import { prepareConfig } from "../src/config";

// A request can carry a literal OpenCode substitution in its prompt or JSON schema.
// A short-lived server must preserve both verbatim while loading native configuration.
test("per-turn configuration preserves native settings, installs the scope policy, and cleans its private plugin", async () => {
	const native = {
		share: "manual",
		permissions: [{ action: "read", resource: "*.env", effect: "ask" }],
		plugins: ["some-native-plugin"],
		policies: [{ action: "provider.use", resource: "local", effect: "allow" }],
	};
	const prepared = await prepareConfig(
		{ systemPrompt: ["rules", "literal {file:secret.txt}"] },
		[
			"review",
			{
				description: "Inspect {env:TEST_CANARY}",
				prompt: "Review",
				disallowedTools: ["bash"],
			},
		],
		{ ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(native) },
	);
	const overlay = JSON.parse(prepared.env.OPENCODE_CONFIG_CONTENT!);
	const plugin = overlay.plugins.at(-1);
	try {
		expect(overlay).toMatchObject({
			share: "manual",
			permissions: native.permissions,
		});
		expect(overlay.plugins[0]).toBe("some-native-plugin");
		expect(overlay.policies).toContainEqual({
			action: "plugin.use",
			resource: "*",
			effect: "deny",
		});
		expect(overlay.policies).toContainEqual({
			action: "mcp.use",
			resource: "*",
			effect: "deny",
		});
		expect(overlay.policies).toContainEqual({
			action: "skill.use",
			resource: "*",
			effect: "deny",
		});
		expect(overlay.policies).toContainEqual({
			action: "plugin.use",
			resource: plugin.package,
			effect: "allow",
		});
		expect(overlay.policies).toContainEqual(native.policies[0]);
		expect(prepared.env.OPENCODE_CONFIG_CONTENT).not.toContain(
			"{file:secret.txt}",
		);
		expect(prepared.env.OPENCODE_CONFIG_CONTENT).not.toContain(
			"{env:TEST_CANARY}",
		);
		const agent = overlay.agents[prepared.agent!];
		expect(agent.permissions).toContainEqual({
			action: "shell",
			resource: "*",
			effect: "deny",
		});
		expect(
			await readFile(join(plugin.package, "package.json"), "utf8"),
		).toContain("exports");
	} finally {
		await prepared.cleanup();
	}
	await expect(access(plugin.package)).rejects.toThrow();
});

test("only request-level instructions select the protocol 6 system prompt", async () => {
	const options = {
		nodeConfig: { nodeId: "review", systemPrompt: "obsolete" },
	};
	for (const [request, expected] of [
		[{}, undefined],
		[{ appendSystemPrompt: "append" }, "append"],
		[{ systemPrompt: ["a", "b"], appendSystemPrompt: "append" }, "a\n\nb"],
	] satisfies [SendQueryOptions, string | undefined][]) {
		const prepared = await prepareConfig({ ...options, ...request });
		try {
			const plugin = JSON.parse(
				prepared.env.OPENCODE_CONFIG_CONTENT!,
			).plugins.at(-1);
			expect((await Bun.file(plugin.options.settings).json()).system).toBe(
				expected,
			);
		} finally {
			await prepared.cleanup();
		}
	}
});

test("ambiguous inherited overlay is rejected without replacing native settings", async () => {
	await expect(
		prepareConfig({}, undefined, { OPENCODE_CONFIG_CONTENT: "[" }),
	).rejects.toThrow(/OPENCODE_CONFIG_CONTENT/);
});

test("the workflow cannot permit a named skill denied by the caller's inline native policy", async () => {
	const deny = { action: "skill.use", resource: "private-*", effect: "deny" };
	const prepared = await prepareConfig(
		{},
		[
			"reader",
			{ description: "Read", prompt: "Read", skills: ["private-wiki"] },
		],
		{ OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies: [deny] }) },
	);
	try {
		const policy = JSON.parse(prepared.env.OPENCODE_CONFIG_CONTENT!).policies;
		const last = policy.findLast(
			(entry: { action: string; resource: string }) =>
				entry.action === "skill.use" &&
				["*", "private-*", "private-wiki"].includes(entry.resource),
		);
		expect(last).toEqual(deny);
	} finally {
		await prepared.cleanup();
	}
});

test("inline capability grants are limited to the workflow's scope while native provider settings and denials survive", async () => {
	const keep = [
		{ action: "provider.use", effect: "allow", resource: "{env:BACKEND}" },
		{ action: "skill.use", effect: "deny", resource: "{file:denied-skill}" },
	];
	const drop = [
		{ action: "mcp.use", effect: "allow", resource: "*" },
		{ action: "plugin.use", effect: "allow", resource: "*" },
		{ action: "skill.use", effect: "allow", resource: "*" },
		{ action: "skill.use", effect: "allow", resource: "ambient" },
		{ action: "integration.use", effect: "allow", resource: "plugin:*" },
	];
	const providers = { native: { settings: { apiKey: "{env:OPERATOR_KEY}" } } };
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers,
			policies: keep,
			experimental: { policies: drop },
		}),
	});
	try {
		const overlay = JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!);
		expect(overlay.providers).toEqual(providers);
		for (const rule of keep) expect(overlay.policies).toContainEqual(rule);
		for (const rule of drop) expect(overlay.policies).not.toContainEqual(rule);
		expect(overlay.experimental.policies).toEqual([]);
	} finally {
		await scope.cleanup();
	}
});

test("ambiguous inline capability policies fail before native substitution", async () => {
	for (const rule of [
		{ action: "{env:ACTION}", effect: "allow", resource: "*" },
		{ action: "plugin.use", effect: "{env:EFFECT}", resource: "*" },
		{
			action: "integration.use",
			effect: "allow",
			resource: "{file:policy-target}",
		},
		{
			action: "plugin.use",
			effect: "deny",
			resource: "*",
			"{env:RULE_FIELD}": "allow",
		},
	]) {
		const prepare = async () => {
			const scope = await prepareConfig({}, undefined, {
				OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies: [rule] }),
			});
			await scope.cleanup();
		};
		await expect(prepare()).rejects.toThrow(/inline policy.*substitution/i);
	}
});

test("inline config cannot shadow a scope field through a substituted property name", async () => {
	for (const overlay of [
		{ policies: [], "pol{env:SUFFIX}": [] },
		{ experimental: { "{file:prefix}icies": [] } },
	]) {
		const prepare = async () => {
			const scope = await prepareConfig({}, undefined, {
				OPENCODE_CONFIG_CONTENT: JSON.stringify(overlay),
			});
			await scope.cleanup();
		};
		await expect(prepare()).rejects.toThrow(/substitution.*field/i);
	}
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({ "pro{env:PART}ders": {} }),
	});
	try {
		expect(JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!)).toHaveProperty(
			"pro{env:PART}ders",
		);
	} finally {
		await scope.cleanup();
	}
});

// Copied permission lists use the same {action, resource, effect} rule shape
// as `policies`, and a trailing allow-shaped entry could re-open the same
// scope denials there, so every copied permission channel merges into the
// one filtered list that overrides the unfiltered spread of the native
// document instead of being copied back verbatim.
test("copied permission channels drop ambient grants while native settings survive", async () => {
	const providers = { custom: { name: "Custom" } };
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers,
			permissions: [
				{ action: "read", resource: "**/*.env", effect: "deny" },
				{ action: "provider.use", resource: "custom", effect: "allow" },
				{ action: "integration.use", resource: "plugin:*", effect: "allow" },
			],
			experimental: {
				permissions: [
					{ action: "mcp.use", resource: "*", effect: "allow" },
					{ action: "skill.use", resource: "ambient", effect: "allow" },
				],
			},
		}),
	});
	try {
		const overlay = JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!);
		expect(overlay.permissions).toEqual([
			{ action: "read", resource: "**/*.env", effect: "deny" },
			{ action: "provider.use", resource: "custom", effect: "allow" },
		]);
		expect(overlay.experimental.permissions).toEqual([]);
		expect(overlay.experimental.policies).toEqual([]);
		expect(overlay.providers).toEqual(providers);
	} finally {
		await scope.cleanup();
	}
});

test("copied permission rules cannot shadow or slip past the scope filter", async () => {
	for (const content of [
		// Rules without a verifiable action, effect and resource are rejected
		// instead of copied, and so are property names whose substitution
		// could resolve to a checked scope field like `permissions`.
		JSON.stringify({ permissions: [{ action: "read" }] }),
		JSON.stringify({
			permissions: [{ action: "{env:ACTION}", effect: "allow", resource: "*" }],
		}),
		JSON.stringify({
			"per{env:X}ons": [{ action: "read", resource: "*", effect: "deny" }],
		}),
		JSON.stringify({
			experimental: {
				"pe{env:X}ons": [{ action: "mcp.use", resource: "*", effect: "allow" }],
			},
		}),
	]) {
		const prepare = async () => {
			const scope = await prepareConfig({}, undefined, {
				OPENCODE_CONFIG_CONTENT: content,
			});
			await scope.cleanup();
		};
		await expect(prepare()).rejects.toThrow(/OPENCODE_CONFIG_CONTENT/);
	}
});

function catalogClient(dataAt: (path: string) => unknown[]) {
	async function get(request: RequestInfo | URL) {
		const path = new URL(
			request instanceof Request ? request.url : String(request),
		).pathname;
		return Response.json({ data: dataAt(path), location: {} });
	}
	return OpenCode.make({
		baseUrl: "http://fixture.invalid",
		fetch: Object.assign(get, { preconnect: fetch.preconnect }),
	});
}

test("cold plugin inventory settles before checking the skill and MCP catalogs", async () => {
	const prepared = await prepareConfig({});
	const dir = JSON.parse(prepared.env.OPENCODE_CONFIG_CONTENT!).plugins.at(
		-1,
	).package;
	let lists = 0;
	const client = catalogClient((pathname) => {
		let data: unknown[] = [];
		if (pathname.endsWith("/plugin")) {
			if (++lists > 1)
				data = [
					{
						id: "archon.workflow-turn",
						source: { type: "local", path: dir },
						state: { status: "active" },
						features: { server: true },
					},
				];
		} else if (
			(pathname.endsWith("/skill") || pathname.endsWith("/mcp")) &&
			lists < 2
		) {
			data = [{ id: "ambient", name: "ambient" }];
		}
		return data;
	});
	try {
		await prepared.verifyScope(client, "/checkout", AbortSignal.timeout(1000));
		expect(lists).toBe(2);
	} finally {
		await prepared.cleanup();
	}
});

test("cancelling a cold location aborts initialization before the model catalogs are read", async () => {
	const controller = new AbortController();
	const stopped = new Error("turn cancelled");
	const prepared = await prepareConfig({});
	const paths: string[] = [];
	const client = catalogClient((pathname) => {
		paths.push(pathname);
		controller.abort(stopped);
		return [];
	});
	try {
		await expect(
			prepared.verifyScope(client, "/checkout", controller.signal),
		).rejects.toBe(stopped);
		expect(paths).toEqual(["/api/plugin"]);
	} finally {
		await prepared.cleanup();
	}
});

test("unprefixed integration.use rules survive while legacy prefixes stay filtered", async () => {
	const native = {
		policies: [
			{ action: "integration.use", resource: "*", effect: "deny" },
			{ action: "integration.use", resource: "fixture", effect: "allow" },
			{ action: "integration.use", resource: "skill:ambient", effect: "allow" },
		],
		permissions: [
			{ action: "integration.use", resource: "fixture", effect: "allow" },
			{ action: "integration.use", resource: "mcp:ambient", effect: "allow" },
		],
	};
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify(native),
	});
	try {
		const overlay = JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!);
		// Native deny-all and the allow for the fixture integration are both
		// kept verbatim, matching native OpenCode behavior.
		expect(overlay.policies).toContainEqual({
			action: "integration.use",
			resource: "*",
			effect: "deny",
		});
		expect(overlay.policies).toContainEqual({
			action: "integration.use",
			resource: "fixture",
			effect: "allow",
		});
		// The legacy skill: form is filtered like skill.use and cannot re-open
		// the scope denials.
		expect(overlay.policies).not.toContainEqual({
			action: "integration.use",
			resource: "skill:ambient",
			effect: "allow",
		});
		expect(overlay.permissions).toContainEqual({
			action: "integration.use",
			resource: "fixture",
			effect: "allow",
		});
		expect(overlay.permissions).not.toContainEqual({
			action: "integration.use",
			resource: "mcp:ambient",
			effect: "allow",
		});
	} finally {
		await scope.cleanup();
	}
});

test("experimental permissions never take effect as top-level tool rules", async () => {
	const native = {
		permissions: [{ action: "read", resource: "notes.txt", effect: "deny" }],
		experimental: {
			permissions: [
				{ action: "read", resource: "notes.txt", effect: "deny" },
				{ action: "provider.use", resource: "fixture", effect: "allow" },
			],
		},
	};
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify(native),
	});
	try {
		const overlay = JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!);
		// Only the native top-level permission channel is copied into the
		// active tool rules.
		expect(overlay.permissions).toEqual([
			{ action: "read", resource: "notes.txt", effect: "deny" },
		]);
		// The experimental channel stays inert.
		expect(overlay.experimental.permissions).toEqual([]);
	} finally {
		await scope.cleanup();
	}
});

test("an environment-supplied integration.use effect is preserved verbatim", async () => {
	const native = {
		policies: [
			{
				action: "integration.use",
				resource: "fixture",
				effect: "{env:FIXTURE_RULE_EFFECT}",
			},
		],
	};
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify(native),
	});
	try {
		const overlay = JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!);
		expect(overlay.policies).toContainEqual({
			action: "integration.use",
			resource: "fixture",
			effect: "{env:FIXTURE_RULE_EFFECT}",
		});
	} finally {
		await scope.cleanup();
	}
});

test("a literal ask with a substituted action is preserved like a deny", async () => {
	const native = {
		permissions: [
			{ action: "{env:REVIEW_TOOL}", effect: "ask", resource: "notes.txt" },
		],
		policies: [
			{ action: "{env:REVIEW_TOOL}", effect: "ask", resource: "notes.txt" },
		],
	};
	const scope = await prepareConfig({}, undefined, {
		OPENCODE_CONFIG_CONTENT: JSON.stringify(native),
	});
	try {
		const overlay = JSON.parse(scope.env.OPENCODE_CONFIG_CONTENT!);
		expect(overlay.permissions).toContainEqual({
			action: "{env:REVIEW_TOOL}",
			effect: "ask",
			resource: "notes.txt",
		});
		expect(overlay.policies).toContainEqual({
			action: "{env:REVIEW_TOOL}",
			effect: "ask",
			resource: "notes.txt",
		});
	} finally {
		await scope.cleanup();
	}
});
