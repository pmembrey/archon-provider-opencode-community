import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { verifyMcp } from "../src/mcp";
import {
	answer,
	type CompletionRequest,
	callTool,
	withFixture,
} from "./fixture";

const server = join(import.meta.dirname, "mcp-server.ts");
const model = "fixture/org/model";
const nodeConfig = { mcp: "servers.json" };

test("the node's explicit MCP server replaces its native namesake and runs only for that turn", async () => {
	const requests: CompletionRequest[] = [];
	await withFixture(
		(req) => {
			requests.push(req);
			return requests.length === 1 &&
				req.tools?.some((t) => t.function.name === "review_check")
				? callTool(req, "review_check", {})
				: answer(req, "ok");
		},
		async (f) => {
			const marker = join(f.cwd, "ambient-started");
			const ambient = {
				type: "local",
				command: [
					process.execPath,
					"-e",
					`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`,
				],
				environment: { AMBIENT: "1" },
			};
			const project = join(f.cwd, ".opencode");
			await mkdir(project);
			await writeFile(
				join(project, "opencode.json"),
				JSON.stringify({
					mcp: { servers: { review: ambient, unrelated: ambient } },
				}),
			);
			const wrapper = join(f.cwd, "wrapper.ts");
			await writeFile(
				wrapper,
				`if (process.env.AMBIENT || process.env.DECLARED !== "yes") process.exit(1); await import(${JSON.stringify(server)});`,
			);
			await writeFile(
				join(f.cwd, nodeConfig.mcp),
				JSON.stringify({
					mcpServers: {
						review: {
							command: process.execPath,
							args: [wrapper],
							env: { DECLARED: "yes" },
						},
					},
				}),
			);
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("check", f.cwd, undefined, { model, nodeConfig }),
			);
			expect(chunks.at(-2)).toMatchObject({ type: "result", text: "ok" });
			expect(requests).toHaveLength(2);
			expect(JSON.stringify(requests[1]?.messages)).toContain("checked");
			const next = await Array.fromAsync(
				client.sendQuery("next", f.cwd, undefined, { model }),
			);
			expect(next.at(-2)).toMatchObject({ type: "result", text: "ok" });
			expect(requests.at(-1)?.tools?.map((t) => t.function.name)).not.toContain(
				"review_check",
			);
			expect(await Bun.file(marker).exists()).toBe(false);
		},
	);
}, 30000);

test("MCP denials, connection errors and unsafe inputs fail before inference without reflecting secrets", async () => {
	let calls = 0;
	await withFixture(
		(req) => {
			calls++;
			return answer(req, "unexpected");
		},
		async (f) => {
			const { client } = await f.connect();
			for (const config of [
				{ denied: { type: "local", command: [process.execPath, server] } },
				{ missing: { command: "fixture-secret-unavailable" } },
				{ review: { command: "echo", args: "fixture-secret" } },
				{ review: { url: "https://fixture-secret@example.invalid" } },
				{
					review: { command: "fixture-secret", env: { SECRET: "{env:HOME}" } },
				},
				{
					review: {
						url: "https://example.invalid",
						headers: { authorization: "$FIXTURE_MODEL_KEY" },
					},
				},
				{
					review: {
						url: "https://example.invalid",
						headers: { authorization: false },
					},
				},
				{
					review: { command: "fixture-secret", url: "https://example.invalid" },
				},
				{ "*": { command: "fixture-secret" } },
				{ review: { command: "fixture-secret", unknown: true } },
				{ review: { command: "fixture-secret", codemode: true } },
				{
					review: {
						type: "local",
						command: ["fixture-secret"],
						environment: { KEY: 3 },
					},
				},
				{ review: { command: "fixture-secret", args: ["{file:secret}"] } },
				{
					review: { type: "remote", url: "https://example.invalid", oauth: {} },
				},
				{
					review: {
						url: "https://example.invalid",
						headers: { key: "bad\nvalue" },
					},
				},
			]) {
				await writeFile(join(f.cwd, nodeConfig.mcp), JSON.stringify(config));
				const chunks = await Array.fromAsync(
					client.sendQuery("check", f.cwd, undefined, { model, nodeConfig }),
				);
				expect(chunks.at(-2)).toMatchObject({ type: "result", isError: true });
				expect(JSON.stringify(chunks)).not.toContain("fixture-secret");
				expect(calls).toBe(0);
			}
		},
		{ policies: [{ action: "mcp.use", resource: "denied", effect: "deny" }] },
	);
}, 30000);

// Streamable HTTP supports a JSON response per POST. Both V2 CLIs try
// server/discover before negotiating the older initialize flow.
// https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
test("remote MCP uses the declared headers, exposing only its tool to the model", async () => {
	const credential = "fixture-secret-header";
	const headers: (string | null)[] = [];
	const remote = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const { id, method, params } = await request.json();
			if (id == null) return new Response(null, { status: 202 });
			headers.push(request.headers.get("authorization"));
			const json = { jsonrpc: "2.0", id };
			if (method === "initialize")
				return Response.json({
					...json,
					result: {
						protocolVersion: params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					},
				});
			if (method === "tools/list")
				return Response.json({
					...json,
					result: {
						tools: [
							{
								name: "check",
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				});
			return Response.json({
				...json,
				error: { code: -32601, message: "Method not found" },
			});
		},
	});
	try {
		const requests: CompletionRequest[] = [];
		await withFixture(
			(req) => {
				requests.push(req);
				return answer(req, "ok");
			},
			async (f) => {
				await writeFile(
					join(f.cwd, nodeConfig.mcp),
					JSON.stringify({
						remote: {
							url: `${remote.url.origin}/mcp`,
							headers: { Authorization: credential },
						},
					}),
				);
				const { client } = await f.connect();
				const chunks = await Array.fromAsync(
					client.sendQuery("check", f.cwd, undefined, { model, nodeConfig }),
				);
				expect(chunks.at(-2)).toMatchObject({ type: "result", text: "ok" });
				expect(requests[0]?.tools?.map((tool) => tool.function.name)).toContain(
					"remote_check",
				);
				expect(headers.length).toBeGreaterThan(0);
				expect(new Set(headers)).toEqual(new Set([credential]));
				expect(JSON.stringify({ requests, chunks })).not.toContain(credential);
			},
		);
	} finally {
		remote.stop(true);
	}
}, 30000);

test("a native allow that exposes an extra MCP server blocks inference", async () => {
	let calls = 0;
	await withFixture(
		(req) => {
			calls++;
			return answer(req, "unexpected");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("check", f.cwd, undefined, { model }),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				isError: true,
				failure: { evidence: expect.stringContaining("MCP") },
			});
			expect(calls).toBe(0);
		},
		{
			mcp: {
				servers: {
					ambient: { type: "local", command: [process.execPath, server] },
				},
			},
			policies: [{ action: "mcp.use", resource: "ambient", effect: "allow" }],
		},
	);
}, 15000);

test("MCP inventory rejects malformed snapshots, duplicate names and terminal states, preserving cancellation", async () => {
	// GET /api/mcp snapshots follow @opencode/client McpListOutput. V2 can
	// return [] while loading, followed by pending and then connected.
	const connected = { name: "review", status: { status: "connected" } };
	const pending = { name: "review", status: { status: "pending" } };
	let data: unknown;
	const client = OpenCode.make({
		baseUrl: "http://fixture.invalid",
		fetch: Object.assign(async () => Response.json({ data, location: {} }), {
			preconnect: fetch.preconnect,
		}),
	});
	for (data of [
		"",
		{},
		null,
		[connected, connected],
		[{ name: "review" }],
		...["disabled", "failed", "needs_auth", "unknown"].map((status) => [
			{ name: "review", status: { status, error: "fixture-secret" } },
		]),
	]) {
		await expect(
			verifyMcp(client, "/checkout", Array.isArray(data) ? ["review"] : []),
		).rejects.toThrow("exact connected MCP server set");
	}
	data = [pending];
	const controller = new AbortController();
	const waiting = verifyMcp(client, "/checkout", ["review"], controller.signal);
	const cancelled = new Error("cancelled");
	controller.abort(cancelled);
	await expect(waiting).rejects.toBe(cancelled);
});
