import { expect, test } from "bun:test";
import {
	createTurnMessageQueue,
	type MessageChunk,
} from "@archon/provider-contract";
import { answer, type CompletionRequest, withFixture } from "./fixture";

const model = "fixture/org/model";
function terminal(chunks: MessageChunk[]) {
	expect(chunks.at(-1)).toEqual({ type: "settled" });
	const result = chunks.at(-2);
	if (result?.type !== "result") throw Error("Missing terminal result");
	return result;
}

test("a fork inherits history, makes one request and leaves its source unchanged", async () => {
	const requests: CompletionRequest[] = [];
	await withFixture(
		(req) => {
			requests.push(req);
			return answer(req, `answer-${requests.length}`);
		},
		async (fixture) => {
			const { client } = await fixture.connect();
			const send = async (prompt: string, id?: string, forkSession?: boolean) =>
				terminal(
					await Array.fromAsync(
						client.sendQuery(prompt, fixture.cwd, id, { model, forkSession }),
					),
				);
			const source = await send("original");
			expect(source.sessionId).toBeTruthy();
			const fork = await send("branch", source.sessionId, true);
			expect(fork).toMatchObject({ text: "answer-2", resumed: true });
			expect(fork.sessionId).toBeTruthy();
			expect(fork.sessionId).not.toBe(source.sessionId);
			expect(
				await send("continue original", source.sessionId, false),
			).toMatchObject({
				text: "answer-3",
				sessionId: source.sessionId,
				resumed: true,
			});
			expect(await send("continue fork", fork.sessionId, false)).toMatchObject({
				text: "answer-4",
				sessionId: fork.sessionId,
				resumed: true,
			});
			expect(
				requests.map((req) =>
					req.messages
						.filter((m) => m.role === "assistant")
						.map((m) => m.content),
				),
			).toEqual([[], ["answer-1"], ["answer-1"], ["answer-1", "answer-2"]]);
			for (const mode of [true, false]) {
				const stale = await send(
					"must not run",
					"ses_this_session_does_not_exist",
					mode,
				);
				expect(stale).toMatchObject({ isError: true, sessionNotFound: true });
				expect(stale).not.toHaveProperty("sessionId");
			}
			expect(requests).toHaveLength(4);
		},
	);
}, 30000);

test("live engine messages reach the same execution in order and preserve turn instructions", async () => {
	const messages = createTurnMessageQueue();
	const requests: CompletionRequest[] = [];
	const instruction = crypto.randomUUID();
	await withFixture(
		async (req) => {
			requests.push(req);
			if (requests.length === 1) {
				messages.push("steer one");
				messages.push("steer two");
				messages.close();
				// Keep the first model request in flight across both native inbox writes.
				await Bun.sleep(400);
			}
			return answer(req, `step-${requests.length}`);
		},
		async (fixture) => {
			const { client } = await fixture.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("start", fixture.cwd, undefined, {
					model,
					turnMessages: messages,
					appendSystemPrompt: instruction,
				}),
			);
			expect(terminal(chunks)).toMatchObject({
				tokens: { input: 14, output: 6 },
			});
			expect(
				chunks.some(
					(c) => c.type === "warning" && c.code === "turn_message.refused",
				),
			).toBe(false);
			expect(requests).toHaveLength(2);
			expect(
				requests[1].messages
					.filter((m) => m.role === "user")
					.map((m) => m.content),
			).toEqual(["start", "steer one", "steer two"]);
			for (const req of requests)
				expect(
					JSON.stringify(req.messages.filter((m) => m.role === "system")),
				).toContain(instruction);
		},
	);
}, 15000);

test("invalid configuration or inventory fails before announcing a session", async () => {
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			return answer(req, "unexpected");
		},
		async (f) => {
			const { client } = await f.connect();
			for (const skill of ["bad*", "absent"]) {
				const chunks = await Array.fromAsync(
					client.sendQuery("must not run", f.cwd, undefined, {
						model,
						nodeConfig: { skills: [skill] },
					}),
				);
				expect(terminal(chunks)).toMatchObject({
					isError: true,
					failure: { class: "misconfigured" },
				});
				expect(chunks.some((c) => c.type === "session")).toBe(false);
			}
			expect(requests).toBe(0);
		},
	);
}, 15000);
