import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessageChunk } from "@archon/provider-contract";
import type { ModelRef } from "@opencode/client";
import { prepareConfig } from "../src/config";
import { STRUCTURED_TOOL } from "../src/constants";
import { ObservedTurn } from "../src/events";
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

function isChildRequest(req: CompletionRequest) {
	return JSON.stringify(req.messages).includes(
		"You are a subagent spawned by another session",
	);
}

function subagentInput(tool: NonNullable<CompletionRequest["tools"]>[number]) {
	const properties = tool.function.parameters.properties as
		| Record<string, unknown>
		| undefined;
	return properties && "agent" in properties
		? {
				agent: "explore",
				description: "review the change",
				prompt: "read note.txt",
			}
		: {
				subagent_type: "explore",
				description: "review the change",
				prompt: "read note.txt",
			};
}

// A long tool-using structured turn: the model starts a child agent, then runs a
// shell command that keeps the turn open while the child finishes. OpenCode
// enqueues the child report as a synthetic item and delivers it before the
// execution settles. The turn must keep observing and fail only for items it
// cannot attribute.
test("a native child report delivered mid-turn does not end the turn", async () => {
	let requests = 0;
	let submitted = false;
	await withFixture(
		(req: CompletionRequest) => {
			if (isChildRequest(req)) return answer(req, "the change looks good");
			requests++;
			if (requests === 1) {
				const tool = req.tools?.find(
					(t) => t.function.name === "subagent" || t.function.name === "task",
				);
				if (!tool) throw new Error("the fixture model has no subagent tool");
				return callTool(req, tool.function.name, subagentInput(tool), "spawn");
			}
			if (requests === 2)
				return callTool(
					req,
					"shell",
					{ command: "sleep 2", description: "hold the turn" },
					"hold",
				);
			// Submit once. The plugin removes the result tool after a submission, so
			// repeating the call would be rejected as unavailable.
			if (submitted) return answer(req, "done");
			submitted = true;
			return callTool(
				req,
				STRUCTURED_TOOL,
				{ value: "reviewed" },
				"submit-result",
			);
		},
		async (fixture) => {
			await writeFile(join(fixture.cwd, "note.txt"), "the change under review");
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
							title: "Child report",
							location: { directory: fixture.cwd },
							model,
						});
						const events = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const connected = await events.next();
						if (connected.done || connected.value.type !== "server.connected")
							throw new Error("OpenCode event stream failed to connect");
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "review the change and delegate the file scan",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						const chunks: MessageChunk[] = [];
						let childSession: string | undefined;
						let childReportID: string | undefined;
						let childReportMetadata: Record<string, unknown> | undefined;
						let deliveredMidTurn = false;
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								30_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const value = event.value;
							if (
								value.type === "session.created" &&
								value.data.parentID === session.id
							)
								childSession = String(value.data.sessionID);
							if (
								value.type === "session.inbox.enqueued" &&
								value.data.sessionID === session.id &&
								value.data.item.type === "synthetic"
							) {
								const metadata = value.data.item.payload.metadata;
								if (metadata?.source === "subagent") {
									childReportID = String(value.data.inboxID);
									childReportMetadata = metadata;
								}
							}
							const wasDone = turn.done;
							if (
								value.type === "session.inbox.delivered" &&
								value.data.inboxID === childReportID
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(childSession).toBeDefined();
						expect(childReportMetadata).toMatchObject({
							source: "subagent",
							childID: childSession,
							state: "completed",
						});
						expect(deliveredMidTurn).toBe(true);
						expect(result.failure).toBeUndefined();
						expect(result.isError).toBeUndefined();
						expect(result.structuredOutput).toEqual({ value: "reviewed" });
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);

// A resumed parent does not create or fork its existing child again: it calls
// subagent with the child's session ID. No creation event names that child, so
// the report is attributable only through the parent's own tool call.
test("a resumed parent accepts a report from the child it reuses", async () => {
	let childID: string | undefined;
	let parentSteps = 0;
	await withFixture(
		(req: CompletionRequest) => {
			if (isChildRequest(req)) return answer(req, "child answer");
			// After a submission the plugin removes every tool and starts a final
			// text step; that request must not advance the script.
			if (!req.tools?.length) return answer(req, "done");
			parentSteps++;
			if (parentSteps === 1)
				return callTool(
					req,
					"subagent",
					{
						agent: "explore",
						description: "start child",
						prompt: "first question",
					},
					"spawn",
				);
			if (parentSteps === 2)
				return callTool(
					req,
					"shell",
					{ command: "sleep 2", description: "hold the turn" },
					"hold-first",
				);
			if (parentSteps === 3)
				return callTool(
					req,
					STRUCTURED_TOOL,
					{ value: "first" },
					"submit-first",
				);
			if (parentSteps === 4) {
				if (!childID) throw new Error("the first turn did not report a child");
				return callTool(
					req,
					"subagent",
					{
						agent: "explore",
						description: "ask again",
						prompt: "second question",
						sessionID: childID,
					},
					"reuse",
				);
			}
			if (parentSteps === 5)
				return callTool(
					req,
					"shell",
					{ command: "sleep 2", description: "hold the turn" },
					"hold-second",
				);
			if (parentSteps === 6)
				return callTool(
					req,
					STRUCTURED_TOOL,
					{ value: "second" },
					"submit-second",
				);
			return answer(req, "done");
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
							title: "Resumed parent",
							location: { directory: fixture.cwd },
							model,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const runTurn = async (text: string) => {
							const events = client.event
								.subscribe({ signal: abort.signal })
								[Symbol.asyncIterator]();
							const connected = await events.next();
							if (connected.done || connected.value.type !== "server.connected")
								throw new Error("OpenCode event stream failed to connect");
							const inbox = await client.session.prompt({
								sessionID: session.id,
								text,
								delivery: "queue",
								metadata: scope.metadata,
							});
							const turn = new ObservedTurn(
								session.id,
								inbox.id,
								schema,
								token,
							);
							const chunks: MessageChunk[] = [];
							const reports: {
								id: string;
								metadata?: Record<string, unknown>;
							}[] = [];
							let deliveredMidTurn = false;
							let childCreated = false;
							while (!turn.done) {
								const event = await withTimeout(
									events.next(),
									30_000,
									"the turn did not finish",
								);
								if (event.done) break;
								const value = event.value;
								if (
									value.type === "session.created" &&
									value.data.parentID === session.id
								)
									childCreated = true;
								if (
									value.type === "session.inbox.enqueued" &&
									value.data.sessionID === session.id &&
									value.data.item.type === "synthetic"
								) {
									const metadata = value.data.item.payload.metadata;
									if (metadata?.source === "subagent")
										reports.push({ id: value.data.inboxID, metadata });
								}
								const wasDone = turn.done;
								if (
									value.type === "session.inbox.delivered" &&
									reports.some((report) => report.id === value.data.inboxID)
								)
									deliveredMidTurn = !wasDone;
								chunks.push(...turn.accept(value));
							}
							await events.return?.();
							return {
								result: chunks.at(-1),
								reports,
								deliveredMidTurn,
								childCreated,
							};
						};

						const first = await runTurn("start a child for the review");
						expect(first.result).toMatchObject({
							type: "result",
							structuredOutput: { value: "first" },
						});
						expect(first.reports).toHaveLength(1);
						childID = first.reports[0]?.metadata?.childID as string;
						expect(childID).toBeDefined();
						expect(first.childCreated).toBe(true);

						const second = await runTurn("ask the child a second question");
						expect(second.result).toMatchObject({
							type: "result",
							structuredOutput: { value: "second" },
						});
						expect(second.reports).toHaveLength(1);
						expect(second.reports[0]?.metadata?.childID).toBe(childID);
						expect(second.deliveredMidTurn).toBe(true);
						// Reusing a child emits no creation or fork event.
						expect(second.childCreated).toBe(false);
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 90_000);

// A background shell job reports its result into the same session. The report
// must be attributed to the turn that started the job, not treated as a foreign
// inbox item.
test("a background shell job's report does not end the turn", async () => {
	let submitReady = false;
	let steps = 0;
	await withFixture(
		(req: CompletionRequest) => {
			// After a submission the plugin removes every tool and starts a final
			// text step; that request must not advance the script.
			if (!req.tools?.length) return answer(req, "done");
			steps++;
			if (steps === 1)
				return callTool(
					req,
					"shell",
					{
						command: "sleep 2; echo done",
						background: true,
						description: "run the tests",
					},
					"bg",
				);
			if (steps === 2)
				return callTool(
					req,
					"shell",
					{ command: "sleep 5", description: "keep working" },
					"hold",
				);
			if (!submitReady) {
				submitReady = true;
				return callTool(
					req,
					STRUCTURED_TOOL,
					{ value: "tests passed" },
					"submit-result",
				);
			}
			return answer(req, "done");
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
							title: "Background job",
							location: { directory: fixture.cwd },
							model,
						});
						const events = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const connected = await events.next();
						if (connected.done || connected.value.type !== "server.connected")
							throw new Error("OpenCode event stream failed to connect");
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "run the tests in the background and keep working",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						const chunks: MessageChunk[] = [];
						const shellSuccessIDs: string[] = [];
						let shellReportID: string | undefined;
						let shellReportMetadata: Record<string, unknown> | undefined;
						let deliveredMidTurn = false;
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								30_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const value = event.value;
							if (
								value.type === "session.tool.success" &&
								value.data.sessionID === session.id
							) {
								const shellID = value.data.metadata?.shellID;
								if (typeof shellID === "string") shellSuccessIDs.push(shellID);
							}
							if (
								value.type === "session.inbox.enqueued" &&
								value.data.sessionID === session.id &&
								value.data.item.type === "synthetic"
							) {
								const metadata = value.data.item.payload.metadata;
								if (metadata?.source === "shell") {
									shellReportID = value.data.inboxID;
									shellReportMetadata = metadata;
								}
							}
							const wasDone = turn.done;
							if (
								value.type === "session.inbox.delivered" &&
								value.data.inboxID === shellReportID
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(deliveredMidTurn).toBe(true);
						expect(shellReportMetadata).toMatchObject({
							source: "shell",
							state: "completed",
						});
						expect(shellSuccessIDs).toContain(
							shellReportMetadata?.shellID as string,
						);
						expect(result.failure).toBeUndefined();
						expect(result.isError).toBeUndefined();
						expect(result.structuredOutput).toEqual({
							value: "tests passed",
						});
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);

// https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts
// The shell tool tells the model to end its response if it has no other work.
test("a structured turn resumes after a status note on shell timeout", async () => {
	let requests = 0;
	await withFixture(
		(req: CompletionRequest) => {
			requests++;
			if (requests === 1)
				return callTool(
					req,
					"shell",
					{ command: "sleep 2; echo calculation=$((40+2))", timeout: 100 },
					"slow",
				);
			if (requests === 2) {
				expect(JSON.stringify(req.messages.at(-1))).toContain(
					"moved to the background",
				);
				return answer(req, "The command is still running.");
			}
			if (requests === 3) {
				expect(JSON.stringify(req.messages.at(-1))).toContain("calculation=42");
				expect(req.tool_choice).toBe("required");
				return answer(req, 'It finished.\n{"value":"42"}');
			}
			throw Error("Unexpected model request");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("Run a slow calculation", f.cwd, undefined, {
					model: "fixture/org/model",
					outputFormat: { type: "json_schema", schema },
				}),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				structuredOutput: { value: "42" },
				tokens: { total: 30 },
			});
			expect(chunks.filter((c) => c.type === "tool_call")).toHaveLength(1);
			expect(requests).toBe(3);
		},
	);
}, 30_000);

// A foreground command that exceeds its timeout is moved to the background and
// reports its result later. The requested input did not ask for the background,
// so the running status from the successful call has to attribute it.
test("a foreground shell that times out is attributed to the turn", async () => {
	let steps = 0;
	await withFixture(
		(req: CompletionRequest) => {
			if (!req.tools?.length) return answer(req, "done");
			steps++;
			if (steps === 1)
				return callTool(
					req,
					"shell",
					{ command: "sleep 2; echo done", timeout: 100 },
					"timeout",
				);
			if (steps === 2)
				return callTool(
					req,
					"shell",
					{ command: "sleep 5", description: "keep working" },
					"hold",
				);
			return callTool(
				req,
				STRUCTURED_TOOL,
				{ value: "timeout passed" },
				"submit-result",
			);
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
							title: "Timed-out shell",
							location: { directory: fixture.cwd },
							model,
						});
						const events = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const connected = await events.next();
						if (connected.done || connected.value.type !== "server.connected")
							throw new Error("OpenCode event stream failed to connect");
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "run sleep with a short timeout and keep working",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						const chunks: MessageChunk[] = [];
						const runningShellIDs: string[] = [];
						let shellReportID: string | undefined;
						let shellReportMetadata: Record<string, unknown> | undefined;
						let deliveredMidTurn = false;
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								30_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const value = event.value;
							if (
								value.type === "session.tool.success" &&
								value.data.sessionID === session.id &&
								value.data.metadata?.status === "running"
							) {
								const shellID = value.data.metadata.shellID;
								if (typeof shellID === "string") runningShellIDs.push(shellID);
							}
							if (
								value.type === "session.inbox.enqueued" &&
								value.data.sessionID === session.id &&
								value.data.item.type === "synthetic"
							) {
								const metadata = value.data.item.payload.metadata;
								if (metadata?.source === "shell") {
									shellReportID = value.data.inboxID;
									shellReportMetadata = metadata;
								}
							}
							const wasDone = turn.done;
							if (
								value.type === "session.inbox.delivered" &&
								value.data.inboxID === shellReportID
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(deliveredMidTurn).toBe(true);
						expect(runningShellIDs).toContain(
							shellReportMetadata?.shellID as string,
						);
						expect(result.failure).toBeUndefined();
						expect(result.isError).toBeUndefined();
						expect(result.structuredOutput).toEqual({
							value: "timeout passed",
						});
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);

// A shell run through Code Mode names the execute tool, not shell, in the
// tool-success event. The native shell.created event names the enclosing call.
test("a Code Mode shell is attributed through shell.created", async () => {
	let steps = 0;
	await withFixture(
		(req: CompletionRequest) => {
			if (!req.tools?.length) return answer(req, "done");
			steps++;
			if (steps === 1)
				return callTool(
					req,
					"execute",
					{
						code: 'return await tools.shell({ command: "sleep 2; echo done", timeout: 100 });',
					},
					"code-mode-shell",
				);
			if (steps === 2)
				return callTool(
					req,
					"execute",
					{
						code: 'const start = Date.now(); while (Date.now() - start < 3000) {} return "waited";',
					},
					"hold",
				);
			return callTool(
				req,
				STRUCTURED_TOOL,
				{ value: "code mode passed" },
				"submit-result",
			);
		},
		async (fixture) => {
			// The installed CLI decides which behavior this test must observe, so
			// a version that must produce a report cannot pass vacuously when one
			// is missing.
			const cli = Bun.spawnSync([fixture.cli, "--version"], {
				env: fixture.env,
				cwd: fixture.cwd,
			});
			expect(cli.exitCode).toBe(0);
			const version = cli.stdout
				.toString()
				.trim()
				.replace(/^opencode v/u, "");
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
							title: "Code Mode shell",
							location: { directory: fixture.cwd },
							model,
						});
						const events = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const connected = await events.next();
						if (connected.done || connected.value.type !== "server.connected")
							throw new Error("OpenCode event stream failed to connect");
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "run the tests through Code Mode with a short timeout",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						const chunks: MessageChunk[] = [];
						const createdShells: { id?: string; callID?: string }[] = [];
						let shellReportID: string | undefined;
						let shellReportMetadata: Record<string, unknown> | undefined;
						let deliveredMidTurn = false;
						// The turn's first tool success is the Code Mode shell script.
						let firstToolOutput: string | undefined;
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								30_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const value = event.value;
							if (value.type === "shell.created") {
								const info = (
									value.data as unknown as {
										info?: {
											id?: string;
											metadata?: { sessionID?: string; callID?: string };
										};
									}
								).info;
								if (info?.metadata?.sessionID === session.id)
									createdShells.push({
										id: info.id,
										callID: info.metadata.callID,
									});
							}
							if (
								value.type === "session.tool.success" &&
								value.data.sessionID === session.id &&
								firstToolOutput === undefined
							)
								firstToolOutput = value.data.content
									.map((part) =>
										part.type === "text" ? part.text : (part.name ?? part.mime),
									)
									.join("\n");
							if (
								value.type === "session.inbox.enqueued" &&
								value.data.sessionID === session.id &&
								value.data.item.type === "synthetic" &&
								value.data.item.payload.metadata?.source === "shell"
							) {
								shellReportID = value.data.inboxID;
								shellReportMetadata = value.data.item.payload.metadata;
							}
							const wasDone = turn.done;
							if (
								value.type === "session.inbox.delivered" &&
								value.data.inboxID === shellReportID
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(result.failure).toBeUndefined();
						expect(result.isError).toBeUndefined();
						expect(result.structuredOutput).toEqual({
							value: "code mode passed",
						});
						// 2.4.4 runs a Code Mode shell to completion inside execute and
						// emits no inbox report; 2.4.3 moves the short-timeout shell to
						// the background and reports it as a synthetic item.
						if (Bun.semver.satisfies(version, ">=2.4.4")) {
							// The shell ran inline: no report may arrive, the created
							// shell is still observed, and the execute tool result
							// carries the command's output.
							expect(shellReportID).toBeUndefined();
							expect(createdShells.length).toBeGreaterThan(0);
							expect(firstToolOutput).toContain("done");
						} else {
							// 2.4.3 must deliver the matching shell report before the
							// turn settles. The created shell must be the one the
							// report names, and 2.4.3 names the enclosing call.
							expect(shellReportID).toBeDefined();
							const created = createdShells.find(
								(shell) => shell.id === shellReportMetadata?.shellID,
							);
							expect(created).toBeDefined();
							expect(created?.callID).toBe("code-mode-shell");
							expect(deliveredMidTurn).toBe(true);
						}
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
		{ experimental: { full_codemode: true } },
	);
}, 60_000);

// A model can background a whole Code Mode execute call: OpenCode returns the
// job ID at once and delivers the job's completion as a synthetic item naming
// that same ID while the turn is still active. The report belongs to the turn
// that started it; a turn that fails on its own job's report is the bug this
// test pins.
test("an explicitly backgrounded Code Mode execute keeps the turn open", async () => {
	let steps = 0;
	await withFixture(
		(req: CompletionRequest) => {
			if (!req.tools?.length) return answer(req, "done");
			steps++;
			if (steps === 1)
				return callTool(
					req,
					"execute",
					{
						code: 'const start = Date.now(); while (Date.now() - start < 3000) {} return "background work";',
						background: true,
					},
					"background-script",
				);
			if (steps === 2)
				return callTool(
					req,
					"execute",
					{
						code: 'const start = Date.now(); while (Date.now() - start < 8000) {} return "waited";',
					},
					"hold",
				);
			return callTool(
				req,
				STRUCTURED_TOOL,
				{ value: "background execute passed" },
				"submit-result",
			);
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
							title: "Background Code Mode execute",
							location: { directory: fixture.cwd },
							model,
						});
						const events = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const connected = await events.next();
						if (connected.done || connected.value.type !== "server.connected")
							throw new Error("OpenCode event stream failed to connect");
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "run the work in the background and submit the result",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						const chunks: MessageChunk[] = [];
						let returnedJobID: string | undefined;
						let reportID: string | undefined;
						let reportedJobID: string | undefined;
						let deliveredMidTurn = false;
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								45_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const value = event.value;
							if (
								value.type === "session.tool.success" &&
								value.data.sessionID === session.id
							) {
								const jobID = value.data.metadata?.jobID;
								if (typeof jobID === "string" && jobID) returnedJobID = jobID;
							}
							if (
								value.type === "session.inbox.enqueued" &&
								value.data.sessionID === session.id &&
								value.data.item.type === "synthetic" &&
								value.data.item.payload.metadata?.source === "codemode"
							) {
								reportID = value.data.inboxID;
								reportedJobID = value.data.item.payload.metadata
									.jobID as string;
							}
							const wasDone = turn.done;
							if (
								value.type === "session.inbox.delivered" &&
								value.data.inboxID === reportID
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(result.failure).toBeUndefined();
						expect(result.isError).toBeUndefined();
						expect(result.structuredOutput).toEqual({
							value: "background execute passed",
						});
						// The call returned its job, the job reported, and the report
						// arrived mid-turn: the turn absorbed its own job's result.
						expect(returnedJobID).toMatch(/^cm_/);
						expect(reportID).toBeDefined();
						expect(reportedJobID).toBe(returnedJobID);
						expect(deliveredMidTurn).toBe(true);
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
		{ experimental: { full_codemode: true } },
	);
}, 90_000);

// The operator can run a shell in the same session while the workflow has an
// execute call open. That shell is announced through session.shell.started and
// must never be treated as a workflow job, even though its completion is
// delivered as a synthetic inbox item.
test("an operator shell during an execute call is not workflow input", async () => {
	let steps = 0;
	await withFixture(
		(req: CompletionRequest) => {
			if (!req.tools?.length) return answer(req, "done");
			steps++;
			if (steps === 1)
				return callTool(
					req,
					"execute",
					{
						code: 'const start = Date.now(); while (Date.now() - start < 4000) {} return "held";',
					},
					"execute-call",
				);
			return callTool(
				req,
				STRUCTURED_TOOL,
				{ value: "should not submit" },
				"submit-result",
			);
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
							title: "Operator shell",
							location: { directory: fixture.cwd },
							model,
						});
						const events = client.event
							.subscribe({ signal: abort.signal })
							[Symbol.asyncIterator]();
						const connected = await events.next();
						if (connected.done || connected.value.type !== "server.connected")
							throw new Error("OpenCode event stream failed to connect");
						const inbox = await client.session.prompt({
							sessionID: session.id,
							text: "keep the turn busy while the operator looks around",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						const chunks: MessageChunk[] = [];
						let operatorShellID: string | undefined;
						let reportShellID: string | undefined;
						let reportID: string | undefined;
						let deliveredMidTurn = false;
						setTimeout(() => {
							void client.session.shell({
								sessionID: session.id,
								command: "sleep 1; echo operator-done",
							});
						}, 800);
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								30_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const value = event.value;
							if (
								value.type === "session.shell.started" &&
								value.data.sessionID === session.id
							)
								operatorShellID = value.data.shell.id;
							if (
								value.type === "session.inbox.enqueued" &&
								value.data.sessionID === session.id &&
								value.data.item.type === "synthetic" &&
								value.data.item.payload.metadata?.source === "shell"
							) {
								reportID = value.data.inboxID;
								reportShellID = value.data.item.payload.metadata
									.shellID as string;
							}
							const wasDone = turn.done;
							if (
								value.type === "session.inbox.delivered" &&
								value.data.inboxID === reportID
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(operatorShellID).toBeDefined();
						expect(reportShellID).toBe(operatorShellID);
						expect(deliveredMidTurn).toBe(true);
						expect(result.isError).toBe(true);
						expect(result.failure?.evidence).toContain(
							"origin: operator shell",
						);
						expect(result.structuredOutput).toBeUndefined();
					},
				);
			} finally {
				abort.abort();
				await scope.cleanup();
			}
		},
		{ experimental: { full_codemode: true } },
	);
}, 90_000);
