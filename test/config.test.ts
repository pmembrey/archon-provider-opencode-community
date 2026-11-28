import { expect, test } from "bun:test";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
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
