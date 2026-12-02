import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	ModelRef,
	OpenCodeClient,
	SessionToolSuccess,
} from "@opencode/client";
import { prepareConfig } from "../src/config";
import { STRUCTURED_TOOL } from "../src/constants";
import { withService } from "../src/runtime";
import {
	answer,
	type CompletionRequest,
	callTool,
	withFixture,
} from "./fixture";

const model: ModelRef = { providerID: "fixture", id: "org/model" };
const schema = {
	type: "object",
	properties: { value: { type: "string" } },
	required: ["value"],
	additionalProperties: false,
};

// One OpenCode service can host more than one session. A second prompt that
// carries the same turn token must not revoke the first session's result tool:
// keying plugin state by session is what makes that possible.

function userText(req: CompletionRequest) {
	return JSON.stringify(
		req.messages.filter((m) => m.role === "user").at(-1)?.content ?? "",
	);
}

async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function observeSession(
	client: OpenCodeClient,
	sessionID: string,
	toolName: string,
) {
	const abort = new AbortController();
	const outcome = Promise.withResolvers<{ ok: boolean; data: unknown }>();
	const terminal = Promise.withResolvers<void>();
	const toolNames = new Map<string, string>();
	let settled = false;
	const iterator = client.event
		.subscribe({ signal: abort.signal })
		[Symbol.asyncIterator]();
	const pump = (async () => {
		const first = await iterator.next();
		if (first.done || first.value.type !== "server.connected")
			throw new Error("OpenCode event stream failed to connect");
		for (;;) {
			const event = await iterator.next();
			if (event.done) return;
			const data = (event.value as { data?: { sessionID?: string } }).data;
			if (data?.sessionID !== sessionID) continue;
			if (event.value.type === "session.tool.input.started") {
				const started = event.value as unknown as {
					data: { id: string; name: string };
				};
				toolNames.set(started.data.id, started.data.name);
			}
			if (
				event.value.type === "session.tool.success" ||
				event.value.type === "session.tool.failed"
			) {
				const toolData = (event.value as { data: { id: string } }).data;
				if (!settled && toolNames.get(toolData.id) === toolName) {
					settled = true;
					outcome.resolve({
						ok: event.value.type === "session.tool.success",
						data: event.value.data,
					});
				}
			}
			if (
				event.value.type === "session.execution.succeeded" ||
				event.value.type === "session.execution.failed" ||
				event.value.type === "session.execution.interrupted"
			)
				terminal.resolve();
		}
	})().catch((cause) => {
		outcome.reject(cause);
		terminal.reject(cause);
	});
	return {
		outcome: outcome.promise,
		terminal: terminal.promise,
		async stop() {
			abort.abort();
			await pump;
		},
	};
}

test("one service isolates structured turn state across two sessions", async () => {
	const aStarted = Promise.withResolvers<void>();
	const releaseA = Promise.withResolvers<void>();
	const bDone = Promise.withResolvers<void>();
	const requests: CompletionRequest[] = [];
	let aRequests = 0;

	await withFixture(
		(req) => {
			requests.push(req);
			const prompt = userText(req);
			if (prompt.includes("session-a") && aRequests++ === 0) {
				aStarted.resolve();
				return releaseA.promise.then(() =>
					callTool(req, STRUCTURED_TOOL, { value: "from-a" }, "result-a"),
				);
			}
			return answer(req, "plain answer");
		},
		async (fixture) => {
			const scope = await prepareConfig(
				{ outputFormat: { type: "json_schema", schema } },
				undefined,
				fixture.env,
			);
			const abort = new AbortController();
			try {
				await withService(
					fixture.cwd,
					scope.env,
					abort.signal,
					async (client) => {
						await scope.verifyScope(client, fixture.cwd);
						const a = await client.session.create({
							title: "A",
							location: { directory: fixture.cwd },
							model,
						});
						const b = await client.session.create({
							title: "B",
							location: { directory: fixture.cwd },
							model,
						});
						const iterator = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const first = await iterator.next();
						expect(first.value?.type).toBe("server.connected");

						const toolNames = new Map<string, string>();
						let toolSuccess: SessionToolSuccess["data"] | undefined;
						let toolFailure: unknown;
						const aDone = Promise.withResolvers<void>();
						const pump = (async () => {
							for (;;) {
								const event = await iterator.next();
								if (event.done) return;
								const type = event.value.type;
								const data = (event.value as { data?: { sessionID?: string } })
									.data;
								if (data?.sessionID !== a.id) {
									if (
										data?.sessionID === b.id &&
										(type === "session.execution.succeeded" ||
											type === "session.execution.failed" ||
											type === "session.execution.interrupted")
									)
										bDone.resolve();
									continue;
								}
								if (type === "session.tool.input.started") {
									const started = event.value as unknown as {
										data: { id: string; name: string };
									};
									toolNames.set(started.data.id, started.data.name);
								}
								if (
									type === "session.tool.success" &&
									toolNames.get(
										(event.value as { data: { id: string } }).data.id,
									) === STRUCTURED_TOOL
								)
									toolSuccess = (event.value as unknown as SessionToolSuccess)
										.data;
								if (
									type === "session.tool.failed" &&
									toolNames.get(
										(event.value as { data: { id: string } }).data.id,
									) === STRUCTURED_TOOL
								)
									toolFailure = event.value.data;
								if (
									type === "session.execution.succeeded" ||
									type === "session.execution.failed" ||
									type === "session.execution.interrupted"
								)
									aDone.resolve();
							}
						})().catch(() => {});

						await client.session.prompt({
							sessionID: a.id,
							text: "session-a",
							delivery: "queue",
							metadata: scope.metadata,
						});
						await withTimeout(
							aStarted.promise,
							15_000,
							"session A never reached the model endpoint",
						);
						await client.session.prompt({
							sessionID: b.id,
							text: "session-b",
							delivery: "queue",
							metadata: scope.metadata,
						});
						await withTimeout(
							bDone.promise,
							15_000,
							"session B did not finish",
						);
						releaseA.resolve();
						await withTimeout(
							aDone.promise,
							15_000,
							"session A did not finish",
						);
						abort.abort();
						await pump;

						expect(toolFailure).toBeUndefined();
						expect(toolSuccess).toMatchObject({ id: "result-a" });
						expect(toolSuccess?.content[0]).toMatchObject({
							type: "text",
							text: "Result submitted. The work is complete.",
						});

						const requestA = requests.find((req) =>
							userText(req).includes("session-a"),
						);
						const requestB = requests.find((req) =>
							userText(req).includes("session-b"),
						);
						for (const req of [requestA, requestB]) {
							expect(req?.tool_choice).toBe("required");
							expect(
								req?.tools?.some(
									(tool) => tool.function.name === STRUCTURED_TOOL,
								),
							).toBe(true);
						}
					},
				);
			} finally {
				releaseA.resolve();
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);

for (const tagged of [false, true]) {
	test(`a queued ${tagged ? "tagged" : "untagged"} prompt keeps an in-flight result alive`, async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const followUpRequest = Promise.withResolvers<CompletionRequest>();
		let firstRequests = 0;

		await withFixture(
			(req) => {
				const prompt = userText(req);
				if (prompt.includes("first")) {
					if (firstRequests++ === 0) {
						firstStarted.resolve();
						return releaseFirst.promise.then(() =>
							callTool(
								req,
								STRUCTURED_TOOL,
								{ value: "first" },
								"first-result",
							),
						);
					}
					return answer(req, "after first");
				}
				if (prompt.includes("follow-up")) {
					followUpRequest.resolve(req);
					return answer(req, "follow-up answer");
				}
				return answer(req, "other");
			},
			async (fixture) => {
				const scope = await prepareConfig(
					{ outputFormat: { type: "json_schema", schema } },
					undefined,
					fixture.env,
				);
				const abort = new AbortController();
				try {
					await withService(
						fixture.cwd,
						scope.env,
						abort.signal,
						async (client) => {
							await scope.verifyScope(client, fixture.cwd);
							const session = await client.session.create({
								title: "Queued",
								location: { directory: fixture.cwd },
								model,
							});
							const observer = observeSession(
								client,
								session.id,
								STRUCTURED_TOOL,
							);
							await client.session.prompt({
								sessionID: session.id,
								text: "first",
								delivery: "queue",
								metadata: scope.metadata,
							});
							await withTimeout(
								firstStarted.promise,
								15_000,
								"first request did not start",
							);
							await client.session.prompt({
								sessionID: session.id,
								text: "follow-up",
								delivery: "queue",
								...(tagged ? { metadata: scope.metadata } : {}),
							});
							releaseFirst.resolve();
							const first = await withTimeout(
								observer.outcome,
								15_000,
								"first result did not finish",
							);
							expect(first).toMatchObject({ ok: true });
							const followUp = await withTimeout(
								followUpRequest.promise,
								15_000,
								"follow-up request did not start",
							);
							await withTimeout(
								observer.terminal,
								15_000,
								"first execution did not finish",
							);
							await observer.stop();
							const names = followUp.tools?.map((tool) => tool.function.name);
							if (tagged) {
								// The first result already submitted. A tagged retry delivered
								// mid-turn must not reopen the result tool or replace it.
								expect(names).toEqual([]);
								expect(followUp.tool_choice).not.toBe("required");
								expect(JSON.stringify(followUp.messages)).toContain(
									"final result has been submitted",
								);
							} else {
								expect(names).toContain("read");
								expect(names).not.toContain(STRUCTURED_TOOL);
								expect(followUp.tool_choice).not.toBe("required");
								expect(JSON.stringify(followUp.messages)).not.toContain(
									"final result has been submitted",
								);
							}
						},
					);
				} finally {
					releaseFirst.resolve();
					abort.abort();
					await scope.cleanup();
				}
			},
		);
	}, 60_000);
}

test("a completed turn does not disable later synthetic work", async () => {
	const syntheticRequest = Promise.withResolvers<CompletionRequest>();
	let firstRequests = 0;

	await withFixture(
		(req) => {
			const prompt = userText(req);
			if (prompt.includes("first")) {
				if (firstRequests++ === 0)
					return callTool(
						req,
						STRUCTURED_TOOL,
						{ value: "first" },
						"first-result",
					);
				return answer(req, "after first");
			}
			if (prompt.includes("synthetic")) {
				syntheticRequest.resolve(req);
				return answer(req, "synthetic answer");
			}
			return answer(req, "other");
		},
		async (fixture) => {
			const scope = await prepareConfig(
				{ outputFormat: { type: "json_schema", schema } },
				undefined,
				fixture.env,
			);
			const abort = new AbortController();
			try {
				await withService(
					fixture.cwd,
					scope.env,
					abort.signal,
					async (client) => {
						await scope.verifyScope(client, fixture.cwd);
						const session = await client.session.create({
							title: "Synthetic",
							location: { directory: fixture.cwd },
							model,
						});
						const observer = observeSession(
							client,
							session.id,
							STRUCTURED_TOOL,
						);
						await client.session.prompt({
							sessionID: session.id,
							text: "first",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const first = await withTimeout(
							observer.outcome,
							15_000,
							"first result did not finish",
						);
						expect(first).toMatchObject({ ok: true });
						await withTimeout(
							observer.terminal,
							15_000,
							"first execution did not finish",
						);
						// The idle hook retires the turn after its final model step.
						await new Promise((resolve) => setTimeout(resolve, 500));
						await client.session.synthetic({
							sessionID: session.id,
							text: "synthetic follow-up",
						});
						const synthetic = await withTimeout(
							syntheticRequest.promise,
							15_000,
							"synthetic request did not start",
						);
						await observer.stop();
						const names = synthetic.tools?.map((tool) => tool.function.name);
						expect(names).toContain("read");
						expect(names).not.toContain(STRUCTURED_TOOL);
						expect(JSON.stringify(synthetic.messages)).not.toContain(
							"final result has been submitted",
						);
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);

test("steering messages delivered in one request apply the last prompt", async () => {
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const steeredRequest = Promise.withResolvers<CompletionRequest>();
	let initialRequests = 0;

	await withFixture(
		(req) => {
			const prompt = userText(req);
			if (prompt.includes("initial-turn")) {
				if (initialRequests++ === 0) {
					firstStarted.resolve();
					return releaseFirst.promise.then(() =>
						callTool(req, "read", { path: "fixture.txt" }),
					);
				}
				return answer(req, "after initial");
			}
			if (prompt.includes("steer-1") || prompt.includes("steer-2")) {
				steeredRequest.resolve(req);
				return answer(req, "steered");
			}
			return answer(req, "other");
		},
		async (fixture) => {
			await writeFile(join(fixture.cwd, "fixture.txt"), "steering fixture");
			const scope = await prepareConfig(
				{ outputFormat: { type: "json_schema", schema } },
				undefined,
				fixture.env,
			);
			const abort = new AbortController();
			try {
				await withService(
					fixture.cwd,
					scope.env,
					abort.signal,
					async (client) => {
						await scope.verifyScope(client, fixture.cwd);
						const session = await client.session.create({
							title: "Steering",
							location: { directory: fixture.cwd },
							model,
						});
						await client.session.prompt({
							sessionID: session.id,
							text: "initial-turn",
							delivery: "queue",
							metadata: scope.metadata,
						});
						await withTimeout(
							firstStarted.promise,
							15_000,
							"initial request did not start",
						);
						await client.session.prompt({
							sessionID: session.id,
							text: "steer-1",
							delivery: "steer",
						});
						await client.session.prompt({
							sessionID: session.id,
							text: "steer-2",
							delivery: "steer",
							metadata: scope.metadata,
						});
						releaseFirst.resolve();
						const steered = await withTimeout(
							steeredRequest.promise,
							15_000,
							"steered request did not start",
						);
						const messages = JSON.stringify(steered.messages);
						expect(messages).toContain("steer-1");
						expect(messages).toContain("steer-2");
						const names = steered.tools?.map((tool) => tool.function.name);
						expect(names).toContain(STRUCTURED_TOOL);
						expect(steered.tool_choice).toBe("required");
					},
				);
			} finally {
				releaseFirst.resolve();
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);

test("a queued tagged follow-up does not affect an ordinary turn in flight", async () => {
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const ordinaryFollowUp = Promise.withResolvers<CompletionRequest>();
	let ordinaryRequests = 0;

	await withFixture(
		(req) => {
			const prompt = userText(req);
			if (prompt.includes("ordinary-turn")) {
				if (ordinaryRequests++ === 0) {
					firstStarted.resolve();
					return releaseFirst.promise.then(() =>
						callTool(req, "read", { path: "fixture.txt" }),
					);
				}
				ordinaryFollowUp.resolve(req);
				return answer(req, "ordinary done");
			}
			return answer(req, "other");
		},
		async (fixture) => {
			await writeFile(join(fixture.cwd, "fixture.txt"), "ordinary fixture");
			const scope = await prepareConfig(
				{ outputFormat: { type: "json_schema", schema } },
				undefined,
				fixture.env,
			);
			const abort = new AbortController();
			try {
				await withService(
					fixture.cwd,
					scope.env,
					abort.signal,
					async (client) => {
						await scope.verifyScope(client, fixture.cwd);
						const session = await client.session.create({
							title: "Ordinary",
							location: { directory: fixture.cwd },
							model,
						});
						await client.session.prompt({
							sessionID: session.id,
							text: "ordinary-turn",
							delivery: "queue",
						});
						await withTimeout(
							firstStarted.promise,
							15_000,
							"ordinary request did not start",
						);
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "queued-follow",
							delivery: "queue",
							metadata: scope.metadata,
						});
						await client.session.inbox.cancel({
							sessionID: session.id,
							inboxID: inbox.id,
						});
						releaseFirst.resolve();
						const followUp = await withTimeout(
							ordinaryFollowUp.promise,
							15_000,
							"ordinary follow-up request did not start",
						);
						const names = followUp.tools?.map((tool) => tool.function.name);
						expect(names).toContain("read");
						expect(names).not.toContain(STRUCTURED_TOOL);
						expect(followUp.tool_choice).not.toBe("required");
					},
				);
			} finally {
				releaseFirst.resolve();
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);
