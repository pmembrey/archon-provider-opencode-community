import { expect, test } from "bun:test";
import type { ModelRef, SessionToolSuccess } from "@opencode/client";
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
	return JSON.stringify(req.messages.filter((m) => m.role === "user"));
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
