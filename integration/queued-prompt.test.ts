import { expect, test } from "bun:test";
import type { MessageChunk } from "@archon/provider-contract";
import type { ModelRef, OpenCodeClient } from "@opencode/client";
import { streamSession, withService } from "../src/runtime";
import { answer, type CompletionRequest, withFixture } from "./fixture";

const model: ModelRef = { providerID: "fixture", id: "org/model" };
const queryModel = "fixture/org/model";

function lastUser(req: CompletionRequest) {
	return JSON.stringify(
		req.messages.filter((message) => message.role === "user").at(-1)?.content ??
			"",
	);
}

/**
 * Leave the session idle with an older prompt still queued: hold an execution,
 * queue the older prompt behind it, then interrupt the hold.
 */
async function seedQueuedPrompt(
	fixture: { cwd: string; env: NodeJS.ProcessEnv },
	holdStarted: Promise<void>,
) {
	const abort = new AbortController();
	let sessionID = "";
	await withService(fixture.cwd, fixture.env, abort.signal, async (client) => {
		const session = await client.session.create({
			title: "Queued prompt",
			location: { directory: fixture.cwd },
			model,
		});
		sessionID = session.id;
		await client.session.prompt({
			sessionID,
			text: "hold the session",
			delivery: "queue",
		});
		await holdStarted;
		await client.session.prompt({
			sessionID,
			text: "older queued prompt",
			delivery: "queue",
		});
		await client.session.interrupt({ sessionID, resume: false });
		await new Promise((resolve) => setTimeout(resolve, 300));
		abort.abort();
	}).catch(() => undefined);
	return sessionID;
}

async function inboxAfter(
	fixture: { cwd: string; env: NodeJS.ProcessEnv },
	sessionID: string,
) {
	return withService(fixture.cwd, fixture.env, undefined, async (client) =>
		(await client.session.inbox.list({ sessionID })).map((item) =>
			JSON.stringify(item.payload),
		),
	);
}

function resultOf(chunks: MessageChunk[]) {
	expect(chunks.at(-1)).toEqual({ type: "settled" });
	return chunks.findLast((chunk) => chunk.type === "result");
}

test("a queued prompt behind a failed older prompt settles and is withdrawn", async () => {
	const holdStarted = Promise.withResolvers<void>();
	const seen: string[] = [];
	await withFixture(
		(req) => {
			const prompt = lastUser(req);
			seen.push(prompt);
			if (prompt.includes("hold the session")) {
				holdStarted.resolve();
				return new Promise<Response>(() => {});
			}
			if (prompt.includes("older queued prompt"))
				return Response.json(
					{ error: { message: "older prompt failed" } },
					{ status: 400 },
				);
			if (prompt.includes("next prompt")) return answer(req, "next result");
			return answer(req, "archon result");
		},
		async (fixture) => {
			const sessionID = await seedQueuedPrompt(fixture, holdStarted.promise);
			const { client } = await fixture.connect();
			try {
				const chunks = await Array.fromAsync(
					client.sendQuery("archon prompt", fixture.cwd, sessionID, {
						model: queryModel,
						abortSignal: AbortSignal.timeout(20_000),
					}),
				);
				const result = resultOf(chunks);
				expect(result).toMatchObject({
					type: "result",
					sessionId: sessionID,
					isError: true,
					failure: { class: "unknown" },
				});
				expect(result?.errors?.join(" ")).toContain("failed another prompt");
				expect(result?.errors?.join(" ")).toContain("withdraw");
			} finally {
				await client.close();
			}
			const inbox = await inboxAfter(fixture, sessionID);
			expect(inbox.join(" ")).not.toContain("archon prompt");
			// A later request must run the new prompt, never the withdrawn one.
			const marker = seen.length;
			const next = await fixture.connect();
			try {
				const laterChunks = await Array.fromAsync(
					next.client.sendQuery("next prompt", fixture.cwd, sessionID, {
						model: queryModel,
						abortSignal: AbortSignal.timeout(20_000),
					}),
				);
				expect(resultOf(laterChunks)).toMatchObject({
					type: "result",
					sessionId: sessionID,
					text: "next result",
				});
			} finally {
				await next.client.close();
			}
			const later = seen.slice(marker);
			expect(later.some((prompt) => prompt.includes("next prompt"))).toBe(true);
			expect(later.some((prompt) => prompt.includes("archon prompt"))).toBe(
				false,
			);
		},
	);
}, 120_000);

test("a queued prompt behind a successful older prompt still runs", async () => {
	const holdStarted = Promise.withResolvers<void>();
	const seen: string[] = [];
	await withFixture(
		(req) => {
			const prompt = lastUser(req);
			seen.push(prompt);
			if (prompt.includes("hold the session")) {
				holdStarted.resolve();
				return new Promise<Response>(() => {});
			}
			if (prompt.includes("older queued prompt"))
				return answer(req, "older result");
			return answer(req, "archon result");
		},
		async (fixture) => {
			const sessionID = await seedQueuedPrompt(fixture, holdStarted.promise);
			const { client } = await fixture.connect();
			try {
				const chunks = await Array.fromAsync(
					client.sendQuery("archon prompt", fixture.cwd, sessionID, {
						model: queryModel,
						abortSignal: AbortSignal.timeout(20_000),
					}),
				);
				const result = resultOf(chunks);
				expect(result).toMatchObject({
					type: "result",
					sessionId: sessionID,
					text: "archon result",
				});
				expect(result?.isError).toBeUndefined();
			} finally {
				await client.close();
			}
			expect(
				seen.some((prompt) => prompt.includes("older queued prompt")),
			).toBe(true);
		},
	);
}, 120_000);

test("a prompt delivered during cancellation is reported as possibly run", async () => {
	const holdStarted = Promise.withResolvers<void>();
	const seen: string[] = [];
	await withFixture(
		(req) => {
			const prompt = lastUser(req);
			seen.push(prompt);
			if (prompt.includes("hold the session")) {
				holdStarted.resolve();
				return new Promise<Response>(() => {});
			}
			if (prompt.includes("older queued prompt"))
				return Response.json(
					{ error: { message: "older prompt failed" } },
					{ status: 400 },
				);
			return answer(req, "archon ran");
		},
		async (fixture) => {
			const abort = new AbortController();
			await withService(
				fixture.cwd,
				fixture.env,
				abort.signal,
				async (client) => {
					const session = await client.session.create({
						title: "Delivery race",
						location: { directory: fixture.cwd },
						model,
					});
					const sessionID = session.id;
					await client.session.prompt({
						sessionID,
						text: "hold the session",
						delivery: "queue",
					});
					await holdStarted.promise;
					await client.session.prompt({
						sessionID,
						text: "older queued prompt",
						delivery: "queue",
					});
					await client.session.interrupt({ sessionID, resume: false });
					await new Promise((resolve) => setTimeout(resolve, 300));

					// Hold the cancel request open so the second client can wake the
					// session and have the queued prompt delivered first.
					const wrapped: OpenCodeClient = {
						...client,
						session: {
							...client.session,
							inbox: {
								...client.session.inbox,
								cancel: async (input, options) => {
									await new Promise((resolve) => setTimeout(resolve, 400));
									return client.session.inbox.cancel(input, options);
								},
							},
						},
					};

					const events = client.event
						.subscribe({ signal: abort.signal })
						[Symbol.asyncIterator]();
					const connected = await events.next();
					if (connected.done) throw new Error("no connection");
					let archonInbox: string | undefined;
					let woke = false;
					const pump = (async () => {
						for (;;) {
							const event = await events.next();
							if (event.done) return;
							const data = event.value.data as {
								sessionID?: string;
								inboxID?: string;
								item?: { type?: string; payload?: { text?: string } };
							};
							if (data.sessionID !== sessionID) continue;
							if (
								event.value.type === "session.inbox.enqueued" &&
								data.item?.type === "user" &&
								data.item.payload?.text === "archon prompt"
							)
								archonInbox = data.inboxID;
							if (
								!woke &&
								event.value.type === "session.execution.failed" &&
								archonInbox
							) {
								woke = true;
								await new Promise((resolve) => setTimeout(resolve, 100));
								await client.session.inbox
									.update({
										sessionID,
										inboxID: archonInbox,
										delivery: "steer",
									})
									.catch(() => undefined);
							}
						}
					})().catch(() => undefined);

					try {
						const chunks = await Array.fromAsync(
							streamSession(wrapped, {
								prompt: "archon prompt",
								cwd: fixture.cwd,
								model,
								resumeSessionId: sessionID,
								options: { abortSignal: AbortSignal.timeout(20_000) },
							}),
						);
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("missing terminal result");
						expect(result).toMatchObject({
							type: "result",
							sessionId: sessionID,
							isError: true,
							failure: { class: "unknown" },
						});
						expect(result?.errors?.join(" ")).toContain(
							"delivered this turn's prompt",
						);
						expect(result?.errors?.join(" ")).toContain("may already have run");
						expect(
							seen.some((prompt) => prompt.includes("archon prompt")),
						).toBe(true);
					} finally {
						abort.abort();
						await Promise.race([
							pump,
							new Promise((resolve) => setTimeout(resolve, 2_000)),
						]);
					}
				},
			);
		},
	);
}, 120_000);

test("a failed cancel that leaves the prompt queued warns and the prompt still runs later", async () => {
	const holdStarted = Promise.withResolvers<void>();
	const archonRan = Promise.withResolvers<void>();
	const seen: string[] = [];
	await withFixture(
		(req) => {
			const prompt = lastUser(req);
			seen.push(prompt);
			if (prompt.includes("hold the session")) {
				holdStarted.resolve();
				return new Promise<Response>(() => {});
			}
			if (prompt.includes("older queued prompt"))
				return Response.json(
					{ error: { message: "older prompt failed" } },
					{ status: 400 },
				);
			if (prompt.includes("archon prompt")) {
				archonRan.resolve();
				return answer(req, "archon ran");
			}
			return answer(req, "wake result");
		},
		async (fixture) => {
			const abort = new AbortController();
			await withService(
				fixture.cwd,
				fixture.env,
				abort.signal,
				async (client) => {
					const session = await client.session.create({
						title: "Failed cancel",
						location: { directory: fixture.cwd },
						model,
					});
					const sessionID = session.id;
					await client.session.prompt({
						sessionID,
						text: "hold the session",
						delivery: "queue",
					});
					await holdStarted.promise;
					await client.session.prompt({
						sessionID,
						text: "older queued prompt",
						delivery: "queue",
					});
					await client.session.interrupt({ sessionID, resume: false });
					await new Promise((resolve) => setTimeout(resolve, 300));

					// The cancel never reaches OpenCode; the prompt stays queued.
					const wrapped: OpenCodeClient = {
						...client,
						session: {
							...client.session,
							inbox: {
								...client.session.inbox,
								cancel: async () => {
									throw new Error("transport failed before the request");
								},
							},
						},
					};

					const chunks = await Array.fromAsync(
						streamSession(wrapped, {
							prompt: "archon prompt",
							cwd: fixture.cwd,
							model,
							resumeSessionId: sessionID,
							options: { abortSignal: AbortSignal.timeout(20_000) },
						}),
					);
					const result = chunks.at(-1);
					if (result?.type !== "result")
						throw new Error("missing terminal result");
					expect(result).toMatchObject({
						type: "result",
						sessionId: sessionID,
						isError: true,
						failure: { class: "unknown" },
					});
					expect(result.errors?.join(" ")).toContain("still queued");
					expect(result.errors?.join(" ")).toContain(
						"may run on a later request",
					);

					// Waking the session runs the prompt the provider could not withdraw.
					await client.session.prompt({
						sessionID,
						text: "wake prompt",
						delivery: "queue",
					});
					await Promise.race([
						archonRan.promise,
						new Promise((_, reject) =>
							setTimeout(
								() => reject(new Error("queued prompt never ran")),
								10_000,
							),
						),
					]);
					expect(seen.some((prompt) => prompt.includes("archon prompt"))).toBe(
						true,
					);
					abort.abort();
				},
			).catch((cause) => {
				abort.abort();
				throw cause;
			});
		},
	);
}, 120_000);

test("a prompt delivered between the two checks is reported as possibly run", async () => {
	const holdStarted = Promise.withResolvers<void>();
	const archonRan = Promise.withResolvers<void>();
	await withFixture(
		(req) => {
			const prompt = lastUser(req);
			if (prompt.includes("hold the session")) {
				holdStarted.resolve();
				return new Promise<Response>(() => {});
			}
			if (prompt.includes("older queued prompt"))
				return Response.json(
					{ error: { message: "older prompt failed" } },
					{ status: 400 },
				);
			if (prompt.includes("archon prompt")) {
				archonRan.resolve();
				return answer(req, "archon ran");
			}
			return answer(req, "wake result");
		},
		async (fixture) => {
			const abort = new AbortController();
			await withService(
				fixture.cwd,
				fixture.env,
				abort.signal,
				async (client) => {
					const session = await client.session.create({
						title: "Between reads",
						location: { directory: fixture.cwd },
						model,
					});
					const sessionID = session.id;
					await client.session.prompt({
						sessionID,
						text: "hold the session",
						delivery: "queue",
					});
					await holdStarted.promise;
					await client.session.prompt({
						sessionID,
						text: "older queued prompt",
						delivery: "queue",
					});
					await client.session.interrupt({ sessionID, resume: false });
					await new Promise((resolve) => setTimeout(resolve, 300));

					let woke = false;
					const wrapped: OpenCodeClient = {
						...client,
						session: {
							...client.session,
							inbox: {
								...client.session.inbox,
								// The cancel never reaches OpenCode.
								cancel: async () => {
									throw new Error("transport failed before the request");
								},
								// Return the queued snapshot, but deliver the prompt after
								// reading it so the runtime's message check sees delivery.
								list: async (input, options) => {
									const items = await client.session.inbox.list(input, options);
									if (!woke) {
										const target = items.find(
											(item) =>
												(item.payload as { text?: string }).text ===
												"archon prompt",
										);
										if (target) {
											woke = true;
											await client.session.inbox
												.update({
													sessionID,
													inboxID: target.id,
													delivery: "steer",
												})
												.catch(() => undefined);
											await new Promise((resolve) => setTimeout(resolve, 100));
										}
									}
									return items;
								},
							},
						},
					};

					const chunks = await Array.fromAsync(
						streamSession(wrapped, {
							prompt: "archon prompt",
							cwd: fixture.cwd,
							model,
							resumeSessionId: sessionID,
							options: { abortSignal: AbortSignal.timeout(20_000) },
						}),
					);
					const result = chunks.at(-1);
					if (result?.type !== "result")
						throw new Error("missing terminal result");
					expect(result).toMatchObject({
						type: "result",
						sessionId: sessionID,
						isError: true,
						failure: { class: "unknown" },
					});
					expect(result.errors?.join(" ")).toContain(
						"delivered this turn's prompt",
					);
					expect(result.errors?.join(" ")).toContain("may already have run");
					expect(result.errors?.join(" ")).not.toContain("was withdrawn");
					expect(woke).toBe(true);
					await Promise.race([
						archonRan.promise,
						new Promise((_, reject) =>
							setTimeout(
								() => reject(new Error("delivered prompt never ran")),
								10_000,
							),
						),
					]);
					abort.abort();
				},
			).catch((cause) => {
				abort.abort();
				throw cause;
			});
		},
	);
}, 120_000);
