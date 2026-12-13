import { expect, test } from "bun:test";
import { createTurnMessageQueue } from "@archon/provider-contract";
import { runProviderConformance } from "@archon/provider-contract/conformance";
import { STRUCTURED_TOOL } from "../src/constants";
import { answer, callTool, withFixture } from "./fixture";

const agent = { description: "Reviewer", prompt: "Return a review" };
const nodeConfig = { nodeId: "group", agents: { first: agent, second: agent } };
const model = "fixture/org/model";
const member = {
	type: "object",
	properties: { answer: { type: "string" } },
	required: ["answer"],
	additionalProperties: false,
};
const schema = {
	type: "object",
	properties: { first: member, second: member },
	required: ["first", "second"],
	additionalProperties: false,
};

test("a V6 group resumes each named session in a new process and validates the node result", async () => {
	let calls = 0;
	await withFixture(
		(req) => {
			calls++;
			const tool = req.tools?.find((t) => t.function.name === STRUCTURED_TOOL);
			if (tool) {
				expect(tool.function.parameters).toMatchObject(member);
				return callTool(req, STRUCTURED_TOOL, { answer: "ok" });
			}
			return answer(
				req,
				req.messages.some(
					(m) => m.role === "assistant" && m.content === "initial answer",
				)
					? "resumed"
					: "initial answer",
			);
		},
		async (f) => {
			const first = await f.connect();
			const chunks = await Array.fromAsync(
				first.client.sendQuery("initial", f.cwd, undefined, {
					model,
					nodeConfig,
					outputFormat: { type: "json_schema", schema },
				}),
			);
			const result = chunks.at(-2);
			if (result?.type !== "result") throw Error("Missing group result");
			expect(result.structuredOutput).toEqual({
				first: { answer: "ok" },
				second: { answer: "ok" },
			});
			const source = result.sessionId!;
			const fork = await Array.fromAsync(
				first.client.sendQuery("branch", f.cwd, source, {
					model,
					nodeConfig,
					forkSession: true,
				}),
			);
			expect(fork.at(-2)).toMatchObject({
				resumed: true,
				text: "## first\n\nresumed\n\n---\n\n## second\n\nresumed",
			});
			expect(
				await runProviderConformance({
					capabilities: first.client.getCapabilities(),
					forkTurn: {
						name: "fork group",
						source,
						run: async function* () {
							yield* fork;
						},
					},
					turns: [
						{
							name: "group",
							run: async function* () {
								yield* chunks;
							},
						},
					],
					failureCases: [],
				}),
			).toEqual([]);
			await first.close();
			const second = await f.connect();
			const resumed = await Array.fromAsync(
				second.client.sendQuery("continue", f.cwd, result.sessionId, {
					model,
					nodeConfig,
				}),
			);
			expect(resumed.at(-2)).toMatchObject({
				resumed: true,
				sessionId: result.sessionId,
				text: "## first\n\nresumed\n\n---\n\n## second\n\nresumed",
			});
			const count = calls;
			const ids = JSON.parse(
				Buffer.from(source.slice(5), "base64url").toString(),
			);
			ids.second = "ses_missing";
			const stale = `ocg1.${Buffer.from(JSON.stringify(ids)).toString("base64url")}`;
			const missing = await Array.fromAsync(
				second.client.sendQuery("stale", f.cwd, stale, { model, nodeConfig }),
			);
			expect(missing.at(-2)).toMatchObject({
				isError: true,
				sessionNotFound: true,
			});
			for (const invalid of [
				member,
				{ ...schema, properties: { first: member } },
				{
					...schema,
					properties: { first: { ...member, required: [] }, second: member },
				},
			]) {
				const bad = await Array.fromAsync(
					second.client.sendQuery("bad", f.cwd, undefined, {
						model,
						nodeConfig,
						outputFormat: { type: "json_schema", schema: invalid },
					}),
				);
				expect(bad.at(-2)).toMatchObject({
					failure: { class: "misconfigured" },
				});
			}
			expect(calls).toBe(count);
		},
	);
}, 30000);

test("steering reaches each live agent once and in order", async () => {
	const turnMessages = createTurnMessageQueue();
	const ready = Promise.withResolvers<void>();
	let count = 0;
	await withFixture(
		async (req) => {
			const users = req.messages
				.filter((m) => m.role === "user")
				.map((m) => m.content);
			if (users.length === 1) {
				if (++count === 2) {
					turnMessages.push("first instruction");
					turnMessages.push("second instruction");
					turnMessages.close();
					ready.resolve();
				}
				await ready.promise;
				await Bun.sleep(400);
				return answer(req, "waiting");
			}
			expect(users).toEqual([
				"start",
				"first instruction",
				"second instruction",
			]);
			return answer(req, "received");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("start", f.cwd, undefined, {
					model,
					nodeConfig,
					turnMessages,
				}),
			);
			expect(chunks.at(-2)).toMatchObject({
				text: "## first\n\nwaitingreceived\n\n---\n\n## second\n\nwaitingreceived",
				tokens: { input: 28, output: 12 },
			});
		},
	);
}, 20000);

test("replacement system prompt drops native instructions and append preserves them", async () => {
	const seen: string[] = [];
	await withFixture(
		(req) => {
			seen.push(
				JSON.stringify(req.messages.filter((m) => m.role === "system")),
			);
			return answer(req, "done");
		},
		async (f) => {
			await Bun.write(`${f.cwd}/AGENTS.md`, "operator-marker");
			const { client } = await f.connect();
			for (const options of [
				{ systemPrompt: "custom-marker" },
				{ appendSystemPrompt: "custom-marker" },
			]) {
				await Array.fromAsync(
					client.sendQuery("hi", f.cwd, undefined, { model, ...options }),
				);
			}
			expect(seen[0]).toContain("custom-marker");
			expect(seen[0]).not.toContain("operator-marker");
			expect(seen[1]).toContain("custom-marker");
			expect(seen[1]).toContain("operator-marker");
		},
	);
}, 15000);
