import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { MessageChunk, ResultChunk } from "@archon/provider-contract";
import {
	answer,
	type CompletionRequest,
	callTool,
	installModels,
	withFixture,
} from "./fixture";

const model = "fixture/org/model";
const deadline = 30_000;
function result(chunks: MessageChunk[]): ResultChunk {
	expect(chunks.at(-1)).toEqual({ type: "settled" });
	const terminal = chunks.at(-2);
	if (terminal?.type !== "result") throw new Error("Missing terminal result");
	return terminal;
}
function lastUser(req: CompletionRequest) {
	return JSON.stringify(
		req.messages.findLast((m) => m.role === "user")?.content,
	);
}

test(
	"the executable resumes durable history in a new process and warns on a missing session",
	async () => {
		const requests: CompletionRequest[] = [];
		const token = crypto.randomUUID();
		await withFixture(
			(req) => {
				requests.push(req);
				return answer(
					req,
					req.messages.some(
						(m) =>
							m.role === "assistant" &&
							JSON.stringify(m.content).includes(token),
					)
						? "remembered"
						: token,
				);
			},
			async (fixture) => {
				const first = await fixture.connect();
				const fresh = await Array.fromAsync(
					first.client.sendQuery("Remember this", fixture.cwd, undefined, {
						model,
					}),
				);
				const firstResult = result(fresh);
				if (!firstResult.sessionId)
					throw new Error("Successful turn omitted a native session ID");
				expect(fresh[0]).toEqual({
					type: "session",
					sessionId: firstResult.sessionId,
				});
				expect(firstResult.text).toBe(token);
				await first.close();

				const second = await fixture.connect();
				const resumed = result(
					await Array.fromAsync(
						second.client.sendQuery(
							"Recall our earlier answer",
							fixture.cwd,
							firstResult.sessionId,
							{
								model,
							},
						),
					),
				);
				expect(resumed).toMatchObject({
					sessionId: firstResult.sessionId,
					resumed: true,
					text: "remembered",
				});

				const absent = await Array.fromAsync(
					second.client.sendQuery(
						"Start again",
						fixture.cwd,
						"ses_this_session_does_not_exist",
						{ model },
					),
				);
				expect(absent[0]).toMatchObject({
					type: "warning",
					code: "opencode.resume_failed",
				});
				const replacement = result(absent);
				expect(replacement).toMatchObject({ resumed: false, text: token });
				expect(replacement.sessionId).not.toBe(firstResult.sessionId);
				expect(
					requests.map(
						(req) => req.messages.filter((m) => m.role === "assistant").length,
					),
				).toEqual([0, 1, 0]);
				expect(requests.every((req) => req.model === "org/model")).toBe(true);
			},
		);
	},
	deadline,
);

test(
	"a new checkout starts fresh and leaves the original session resumable",
	async () => {
		const histories: unknown[][] = [];
		await withFixture(
			(req) => {
				histories.push(
					req.messages
						.filter((m) => m.role === "assistant")
						.map((m) => m.content),
				);
				return answer(req, `answer-${histories.length}`);
			},
			async (f) => {
				const other = join(f.cwd, "../worktree");
				await mkdir(other);
				const { client } = await f.connect();
				const send = (cwd: string, id?: string) =>
					Array.fromAsync(client.sendQuery("go", cwd, id, { model }));
				const source = result(await send(f.cwd)).sessionId;
				expect(source).toBeTruthy();
				const fresh = await send(other, source);
				expect(fresh[0]).toMatchObject({
					type: "warning",
					code: "opencode.resume_failed",
					message: expect.stringContaining("Starting fresh conversation"),
				});
				const replacement = result(fresh);
				expect(replacement).toMatchObject({ resumed: false, text: "answer-2" });
				expect(replacement.sessionId).not.toBe(source);
				expect(result(await send(other, replacement.sessionId))).toMatchObject({
					resumed: true,
					sessionId: replacement.sessionId,
				});
				expect(result(await send(f.cwd, source))).toMatchObject({
					resumed: true,
					sessionId: source,
				});
				expect(histories).toEqual([[], [], ["answer-2"], ["answer-1"]]);
			},
		);
	},
	deadline,
);

test.skipIf(process.platform === "win32")(
	"a cold native service exit is reported and only startup is retried",
	async () => {
		let modelCalls = 0;
		await withFixture(
			(req) => {
				modelCalls++;
				return answer(req, "ready");
			},
			async (fixture) => {
				const cli = Bun.which("opencode", { PATH: fixture.env.PATH });
				if (!cli) throw new Error("Fixture OpenCode executable missing");
				const bin = join(fixture.cwd, "bin");
				await mkdir(bin);
				const wrapper = join(bin, "opencode");
				await writeFile(
					wrapper,
					'#!/bin/sh\nif mkdir "$ARCHON_COLD_START" 2>/dev/null; then exit 1; fi\nexec "$ARCHON_TEST_CLI" "$@"\n',
					{ mode: 0o755 },
				);
				Object.assign(fixture.env, {
					PATH: bin + delimiter + fixture.env.PATH,
					ARCHON_TEST_CLI: cli,
					ARCHON_COLD_START: join(fixture.cwd, "cold-start"),
				});
				const { client } = await fixture.connect();
				const chunks = await Array.fromAsync(
					client.sendQuery("Start once", fixture.cwd, undefined, { model }),
				);
				expect(chunks[0]).toMatchObject({
					type: "warning",
					code: "opencode.service_start_retry",
				});
				expect(result(chunks)).toMatchObject({ text: "ready" });
				expect(modelCalls).toBe(1);
			},
		);
	},
	deadline,
);

test.skipIf(process.platform === "win32")(
	"model discovery retries a cold startup and makes no inference calls",
	async () => {
		let inference = 0;
		await withFixture(
			(req) => {
				inference++;
				return answer(req, "unexpected");
			},
			async (fixture) => {
				const cli = Bun.which("opencode", { PATH: fixture.env.PATH });
				if (!cli) throw new Error("Fixture OpenCode executable missing");
				const bin = join(fixture.cwd, "bin");
				const starts = join(fixture.cwd, "starts");
				await mkdir(bin);
				const wrapper = join(bin, "opencode");
				await writeFile(
					wrapper,
					'#!/bin/sh\nprintf \'start\\n\' >> "$ARCHON_STARTS"\nif mkdir "$ARCHON_COLD_START" 2>/dev/null; then exit 1; fi\nexec "$ARCHON_TEST_CLI" "$@"\n',
					{ mode: 0o755 },
				);
				Object.assign(fixture.env, {
					PATH: bin + delimiter + fixture.env.PATH,
					ARCHON_TEST_CLI: cli,
					ARCHON_COLD_START: join(fixture.cwd, "cold-start"),
					ARCHON_STARTS: starts,
				});
				const { client } = await fixture.connect();
				const models = await installModels(client, AbortSignal.timeout(15_000));
				expect(models.map((model) => model.id).sort()).toEqual([
					"fixture/alternate",
					"fixture/org/model",
				]);
				expect((await Bun.file(starts).text()).trim().split("\n")).toHaveLength(
					2,
				);
				expect(inference).toBe(0);
			},
		);
	},
	deadline,
);

test.skipIf(process.platform === "win32")(
	"model discovery fails after exactly two failed startups",
	async () => {
		await withFixture(
			(req) => answer(req, "unexpected"),
			async (fixture) => {
				const bin = join(fixture.cwd, "bin");
				const starts = join(fixture.cwd, "starts");
				await mkdir(bin);
				const wrapper = join(bin, "opencode");
				await writeFile(
					wrapper,
					"#!/bin/sh\nprintf 'start\\n' >> \"$ARCHON_STARTS\"\nexit 1\n",
					{ mode: 0o755 },
				);
				Object.assign(fixture.env, {
					PATH: bin + delimiter + fixture.env.PATH,
					ARCHON_STARTS: starts,
				});
				const { client } = await fixture.connect();
				await expect(
					client.listModels({
						scope: "install",
						env: {},
						signal: AbortSignal.timeout(15_000),
					}),
				).resolves.toEqual({ state: "failed", reason: expect.any(String) });
				expect((await Bun.file(starts).text()).trim().split("\n")).toHaveLength(
					2,
				);
			},
		);
	},
	deadline,
);

test(
	"a named agent selects its own model and tools and preserves both sets of instructions",
	async () => {
		const role = crypto.randomUUID(),
			policy = crypto.randomUUID();
		const requests: CompletionRequest[] = [];
		await withFixture(
			(req) => {
				requests.push(req);
				return answer(req, "reviewed");
			},
			async (fixture) => {
				const { client } = await fixture.connect();
				const chunks = await Array.fromAsync(
					client.sendQuery("Review the working tree", fixture.cwd, undefined, {
						model,
						systemPrompt: [policy, "second instruction"],
						nodeConfig: {
							agents: {
								review: {
									description: "Reviewer",
									prompt: role,
									model: "fixture/alternate",
									tools: ["read"],
									disallowedTools: ["shell"],
								},
							},
						},
					}),
				);
				expect(result(chunks)).toMatchObject({
					text: "reviewed",
					resolvedModel: { id: "fixture/alternate" },
				});
				expect(requests).toHaveLength(1);
				const [req] = requests;
				expect(req.model).toBe("alternate");
				const system = JSON.stringify(
					req.messages.filter((message) => message.role === "system"),
				);
				expect(system).toContain(role);
				expect(system).toContain(policy);
				expect(system).toContain("second instruction");
				const names = req.tools?.map((t) => t.function.name);
				expect(names).toContain("read");
				expect(names).not.toContain("shell");
			},
		);
	},
	deadline,
);

test(
	"two named agents isolate models and tool calls and return ordered results",
	async () => {
		const roles = { review: crypto.randomUUID(), check: crypto.randomUUID() };
		const secret = crypto.randomUUID();
		const requests: CompletionRequest[] = [];
		await withFixture(
			(req) => {
				requests.push(req);
				if (!req.messages.some((m) => m.role === "tool"))
					return callTool(req, "read", { path: "fixture.txt" }, "same-id");
				return answer(
					req,
					(req.model === "alternate" ? "checker " : "reviewer ") + secret,
				);
			},
			async (fixture) => {
				await writeFile(join(fixture.cwd, "fixture.txt"), secret);
				const { client } = await fixture.connect();
				const chunks = await Array.fromAsync(
					client.sendQuery("Use your assigned tools", fixture.cwd, undefined, {
						model,
						nodeConfig: {
							nodeId: "review-check",
							agents: {
								review: {
									description: "Reviewer",
									prompt: roles.review,
									disallowedTools: ["edit"],
								},
								check: {
									description: "Checker",
									prompt: roles.check,
									model: "fixture/alternate",
									disallowedTools: ["shell"],
								},
							},
						},
					}),
				);
				expect(result(chunks)).not.toHaveProperty("failure");
				const id = result(chunks).sessionId;
				if (!id) throw Error("Missing group session ID");
				expect(chunks.filter((c) => c.type === "session")).toEqual([
					{ type: "session", sessionId: id },
				]);
				const messages = chunks
					.flatMap((c) => (c.type === "agent_message_chunk" ? [c.text] : []))
					.join("");
				expect(messages).toContain(`reviewer ${secret}`);
				expect(messages).toContain(`checker ${secret}`);
				expect(messages.indexOf(`reviewer ${secret}`)).toBeLessThan(
					messages.indexOf(`checker ${secret}`),
				);
				expect(
					chunks
						.flatMap((c) => (c.type === "tool_call" ? [c.toolCallId] : []))
						.sort(),
				).toEqual(["check:same-id", "review:same-id"]);
				expect(
					chunks
						.flatMap((c) =>
							c.type === "tool_call_update" && c.status === "completed"
								? [c.toolCallId]
								: [],
						)
						.sort(),
				).toEqual(["check:same-id", "review:same-id"]);
				expect(requests).toHaveLength(4);
				for (const req of requests) {
					const checker = req.model === "alternate";
					const system = JSON.stringify(
						req.messages.filter((m) => m.role === "system"),
					);
					expect(system).toContain(checker ? roles.check : roles.review);
					expect(system).not.toContain(checker ? roles.review : roles.check);
					const tools = req.tools?.map((t) => t.function.name);
					expect(tools).toContain(checker ? "edit" : "shell");
					expect(tools).not.toContain(checker ? "shell" : "edit");
					if (req.messages.some((m) => m.role === "tool"))
						expect(
							JSON.stringify(req.messages.filter((m) => m.role === "tool")),
						).toContain(secret);
				}
				expect(result(chunks).tokens).toMatchObject({ input: 28, output: 12 });
			},
		);
	},
	deadline,
);

test(
	"unattended read and shell prompts refuse only the tools and let the turn finish",
	async () => {
		const called: CompletionRequest[] = [];
		await withFixture(
			(req) => {
				called.push(req);
				if (called.length === 1)
					return callTool(req, "read", { path: "fixture.txt" });
				if (called.length === 2)
					return callTool(
						req,
						"shell",
						{ command: "echo hello", description: "greet" },
						"second",
					);
				return answer(req, "finished without reading");
			},
			async (fixture) => {
				const secret = crypto.randomUUID();
				await writeFile(join(fixture.cwd, "fixture.txt"), secret);
				const { client } = await fixture.connect();
				const chunks = await Array.fromAsync(
					client.sendQuery("Read the fixture", fixture.cwd, undefined, {
						model,
					}),
				);
				expect(result(chunks)).toMatchObject({
					text: "finished without reading",
					stopReason: "end_turn",
				});
				expect(
					chunks.filter((c) => c.type === "tool_call_update"),
				).toMatchObject([
					{
						toolCallId: "call-fixture",
						status: "failed",
						refused: true,
					},
					{ toolCallId: "second", status: "failed", refused: true },
				]);
				expect(called).toHaveLength(3);
				expect(JSON.stringify([called, chunks])).not.toContain(secret);
			},
			{
				permissions: [
					{ action: "read", resource: "*", effect: "ask" },
					{ action: "shell", resource: "*", effect: "ask" },
				],
			},
		);
	},
	deadline,
);

test(
	"cancelling an in-flight model request leaves a concurrent turn able to finish",
	async () => {
		const stopped = Promise.withResolvers<void>(),
			active = Promise.withResolvers<void>();
		const disconnected = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const controller = new AbortController();
		let requestClosed = false;
		function onDisconnect() {
			requestClosed = true;
			disconnected.resolve();
		}
		const safety = AbortSignal.timeout(18_000);
		const wait = <T>(promise: Promise<T>) =>
			new Promise<T>((resolve, reject) => {
				safety.throwIfAborted();
				const abort = () => reject(safety.reason);
				safety.addEventListener("abort", abort, { once: true });
				void promise
					.then(resolve, reject)
					.finally(() => safety.removeEventListener("abort", abort));
			});
		await withFixture(
			async (req, signal) => {
				if (lastUser(req).includes("cancel-me")) {
					stopped.resolve();
					signal.addEventListener("abort", onDisconnect, { once: true });
					return new Response(
						new ReadableStream({
							start(c) {
								c.enqueue(new TextEncoder().encode(": waiting\n\n"));
							},
							cancel: onDisconnect,
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				active.resolve();
				await wait(release.promise);
				return answer(req, "survivor completed");
			},
			async (fixture) => {
				const { client } = await fixture.connect();
				const stream = client.sendQuery("cancel-me", fixture.cwd, undefined, {
					model,
					abortSignal: controller.signal,
				});
				const first = await stream.next();
				expect(first.value).toMatchObject({ type: "session" });
				const cancelledChunks: MessageChunk[] = [];
				const cancelled = (async () => {
					try {
						for await (const chunk of stream) cancelledChunks.push(chunk);
					} catch (cause) {
						if (!controller.signal.aborted) throw cause;
					}
				})();
				const survivor = Array.fromAsync(
					client.sendQuery("survivor", fixture.cwd, undefined, {
						model,
						abortSignal: safety,
					}),
				);
				try {
					await wait(Promise.all([stopped.promise, active.promise]));
					expect(requestClosed).toBe(false);
					controller.abort();
					await wait(cancelled);
					expect(
						cancelledChunks.some((c) => c.type === "result" && !c.failure),
					).toBe(false);
					await wait(disconnected.promise);
				} finally {
					controller.abort();
					release.resolve();
				}
				const chunks = await survivor;
				expect(result(chunks)).toMatchObject({ text: "survivor completed" });
				if (first.value?.type === "session")
					expect(result(chunks).sessionId).not.toBe(first.value.sessionId);
			},
		);
	},
	deadline,
);
