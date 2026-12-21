import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	checkCredentialStatuses,
	runProviderConformance,
} from "@archon/provider-contract/conformance";
import { STRUCTURED_TOOL } from "../src/constants";
import { createProvider } from "../src/provider";
import { streamSession, withService } from "../src/runtime";
import { answer, callTool, installModels, withFixture } from "./fixture";

test("the compiled binary conforms to protocol 8 and lists configured models", async () => {
	let completions = 0;
	await withFixture(
		(req) => {
			completions++;
			const task = JSON.stringify(
				req.messages.filter((m) => m.role === "user"),
			);
			const status = task.includes("auth-fixture")
				? 401
				: task.includes("throttle-fixture")
					? 429
					: 0;
			if (status)
				return Response.json(
					{
						error: {
							type: "fixture",
							message:
								status === 401 ? "fixture-auth-denied" : "fixture-rate-limited",
						},
					},
					{ status },
				);
			return answer(req, "fixture success");
		},
		async (f) => {
			const { client } = await f.connect();
			const { signal } = new AbortController();
			expect(client.descriptor.protocol).toBe(8);
			expect((await client.diagnose({ signal })).checks[0].status).toBe("ok");
			expect((await installModels(client, signal)).map((m) => m.id)).toContain(
				"fixture/org/model",
			);
			expect(
				await checkCredentialStatuses([
					{
						name: "native auth",
						secret: "fixture-only",
						expected: "not_checked",
						check: () =>
							client.checkCredential({
								env: { TEST_KEY: "fixture-only" },
								signal,
							}),
					},
				]),
			).toEqual([]);
			const key = crypto.randomUUID();
			const rejected = await Array.fromAsync(
				client.sendQuery("credential-bound turn", f.cwd, undefined, {
					model: "fixture/org/model",
					userCredentials: [{ kind: "api_key", vendor: "fixture", key }],
				}),
			);
			expect(rejected).toMatchObject([
				{
					type: "result",
					isError: true,
					failure: { evidence: expect.stringContaining("native credentials") },
				},
				{ type: "settled" },
			]);
			expect(JSON.stringify(rejected)).not.toContain(key);
			expect(completions).toBe(0);
			const turn = (prompt: string) =>
				client.sendQuery(prompt, f.cwd, undefined, {
					model: "fixture/org/model",
				});
			const source = (await Array.fromAsync(turn("source"))).find(
				(c) => c.type === "session",
			)!.sessionId;
			const fork = await Array.fromAsync(
				client.sendQuery("fork", f.cwd, source, {
					model: "fixture/org/model",
					forkSession: true,
				}),
			);
			expect(fork.at(-2)).toMatchObject({
				resumed: true,
				text: "fixture success",
			});
			expect(
				await runProviderConformance({
					forkTurn: {
						name: "immutable fork",
						source,
						run: async function* () {
							yield* fork;
						},
					},
					capabilities: client.getCapabilities(),
					turns: [{ name: "completed", run: () => turn("ordinary") }],
					failureCases: [
						{
							name: "auth",
							expected: "auth",
							evidence: "OpenCode authentication failed",
							run: () => turn("auth-fixture"),
						},
						{
							name: "throttle",
							expected: "rate_limited",
							evidence: "OpenCode rate limit exceeded",
							run: () => turn("throttle-fixture"),
						},
					],
				}),
			).toEqual([]);
		},
	);
}, 90000);

test("an ordinary tool can run before the schema-bearing final tool", async () => {
	const token = crypto.randomUUID();
	const seal = crypto.randomUUID();
	const schema = {
		type: "object",
		properties: {
			value: { type: "string" },
			seal: { type: "string", enum: [seal] },
		},
		required: ["value", "seal"],
		additionalProperties: false,
	};
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			const tools = req.tools ?? [];
			if (requests <= 2) {
				const result = tools.find((t) => t.function.name === STRUCTURED_TOOL);
				expect(result?.function.parameters).toMatchObject(schema);
				expect(result?.function.strict).toBe(true);
				expect(req.tool_choice).toBe("required");
				expect(tools.some((t) => t.function.name === "read")).toBe(true);
			}
			if (requests === 1) return callTool(req, "read", { path: "value.txt" });
			if (requests === 2) {
				expect(
					JSON.stringify(req.messages.filter((m) => m.role === "tool")),
				).toContain(token);
				return callTool(req, STRUCTURED_TOOL, { value: token, seal });
			}
			expect(requests).toBe(3);
			expect(tools).toHaveLength(0);
			return answer(req, "done");
		},
		async (f) => {
			await writeFile(join(f.cwd, "value.txt"), token);
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery(
					"Read value.txt and submit the value.",
					f.cwd,
					undefined,
					{
						model: "fixture/org/model",
						outputFormat: { type: "json_schema", schema },
					},
				),
			);
			expect(
				chunks
					.filter((c) => c.type === "tool_call_update")
					.map((c) => c.status),
			).toEqual(["completed", "completed"]);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				structuredOutput: { value: token, seal },
				stopReason: "end_turn",
			});
			expect(chunks.at(-1)).toEqual({ type: "settled" });
		},
	);
}, 30000);

test("a backend ignoring required tool choice can return a validated JSON answer", async () => {
	await withFixture(
		(req) => {
			expect(req.tool_choice).toBe("required");
			return answer(req, '{"value":"unsubmitted"}');
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("Return the result", f.cwd, undefined, {
					model: "fixture/org/model",
					outputFormat: {
						type: "json_schema",
						schema: {
							type: "object",
							properties: { value: { type: "string" } },
							required: ["value"],
						},
					},
				}),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				text: '{"value":"unsubmitted"}',
				structuredOutput: { value: "unsubmitted" },
				tokens: { input: 7, output: 3 },
			});
		},
	);
}, 30000);

test("upstream tool conformance observes successful, failed and interrupted reads", async () => {
	await withFixture(
		(req) => {
			if (JSON.stringify(req.messages).includes("fork-probe"))
				return answer(req, "ready");
			const count = req.messages.filter((m) => m.role === "tool").length;
			const file = ["exists.txt", "absent.txt", "blocked.txt"][count];
			if (!file) throw Error("OpenCode continued past interruption");
			return callTool(req, "read", { path: file }, `call-${count}`);
		},
		async (f) => {
			await writeFile(join(f.cwd, "exists.txt"), "fixture");
			await writeFile(join(f.cwd, "blocked.txt"), "unread");
			const { client } = await f.connect();
			const model = "fixture/org/model";
			// Keep access to the native session so we can interrupt the running
			// tool without cancelling Archon's subscription to its terminal events.
			const chunks = await withService(
				f.cwd,
				f.env,
				undefined,
				async (native) => {
					const provider = createProvider((args) =>
						streamSession(native, args),
					);
					const observed = [];
					let sessionID = "";
					for await (const chunk of provider.sendQuery(
						"Read the files.",
						f.cwd,
						undefined,
						{ model },
					)) {
						observed.push(chunk);
						if (chunk.type === "session") sessionID = chunk.sessionId;
						if (chunk.type === "tool_call" && chunk.toolCallId === "call-2")
							await native.session.interrupt({ sessionID, resume: false });
					}
					return observed;
				},
			);
			expect(
				chunks
					.filter((c) => c.type === "tool_call_update")
					.map((c) => c.status),
			).toEqual(["completed", "failed", "cancelled"]);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				stopReason: "cancelled",
			});
			const source = (
				await Array.fromAsync(
					client.sendQuery("fork-probe", f.cwd, undefined, { model }),
				)
			).find((c) => c.type === "session")!.sessionId;
			const fork = await Array.fromAsync(
				client.sendQuery("branch", f.cwd, source, { model, forkSession: true }),
			);
			const observed = {
				name: "native read lifecycle",
				run: async function* () {
					yield* chunks;
				},
			};
			expect(
				await runProviderConformance({
					capabilities: client.getCapabilities(),
					forkTurn: {
						name: "fork",
						source,
						run: async function* () {
							yield* fork;
						},
					},
					turns: [],
					failureCases: [],
					toolTurn: observed,
				}),
			).toEqual([]);
		},
		{
			permissions: [
				{ action: "read", resource: "*blocked.txt", effect: "ask" },
			],
		},
	);
}, 30000);

test("an environment-supplied integration.use effect keeps model discovery native", async () => {
	await withFixture(
		(req) => answer(req, "fixture success"),
		async (f) => {
			const { client } = await f.connect();
			const { signal } = new AbortController();
			const models = (await installModels(client, signal)).map((m) => m.id);
			expect(models).toContain("fixture/org/model");
			expect(models).toContain("fixture/alternate");
		},
		{},
		{
			FIXTURE_RULE_EFFECT: "allow",
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				policies: [
					{
						action: "integration.use",
						resource: "fixture",
						effect: "{env:FIXTURE_RULE_EFFECT}",
					},
				],
			}),
		},
	);
}, 90000);

test("an environment-supplied ask permission keeps model discovery native", async () => {
	await withFixture(
		(req) => answer(req, "fixture success"),
		async (f) => {
			const { client } = await f.connect();
			const { signal } = new AbortController();
			const models = (await installModels(client, signal)).map((m) => m.id);
			expect(models).toContain("fixture/org/model");
			expect(models).toContain("fixture/alternate");
		},
		{},
		{
			REVIEW_TOOL: "read",
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				permissions: [
					{
						action: "{env:REVIEW_TOOL}",
						effect: "ask",
						resource: "notes.txt",
					},
				],
			}),
		},
	);
}, 90000);

// Archon 0.20 only permits the native login in install scope.
// https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/provider-contract/src/agent-provider.ts
test("stored credential discovery cannot borrow or pollute an install catalog", async () => {
	await withFixture(
		(req) => answer(req, "unexpected"),
		async (f) => {
			const { client } = await f.connect();
			const signal = AbortSignal.timeout(15000);
			const key = crypto.randomUUID();
			const credentials = {
				userCredentials: [{ kind: "api_key" as const, vendor: "fixture", key }],
			};
			const envKeys = { userCredentialEnvKeys: ["FIXTURE_MODEL_KEY"] };
			for (const binding of [{}, credentials, envKeys]) {
				expect(
					await client.listModels({
						scope: "user",
						env: {},
						signal,
						...binding,
					}),
				).toEqual({ state: "unsupported" });
			}
			expect((await installModels(client, signal)).map((m) => m.id)).toContain(
				"fixture/org/model",
			);
			for (const binding of [envKeys, credentials]) {
				const result = await client.listModels({
					scope: "install",
					env: {},
					signal,
					...binding,
				});
				expect(result).toMatchObject({
					state: "failed",
					reason: expect.any(String),
				});
				expect(JSON.stringify(result)).not.toContain(key);
			}
			expect(
				await client.listModels({
					scope: "user",
					env: {},
					signal,
					...credentials,
				}),
			).toEqual({ state: "unsupported" });
		},
	);
}, 30000);

test("a native installation with no available chat models is not connected", async () => {
	await withFixture(
		(req) => answer(req, "unexpected"),
		async (f) => {
			const { client } = await f.connect();
			expect(
				await client.listModels({
					scope: "install",
					env: {},
					signal: AbortSignal.timeout(15000),
				}),
			).toEqual({ state: "not_connected" });
		},
		{ policies: [{ action: "provider.use", resource: "*", effect: "deny" }] },
	);
}, 30000);
