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

// A long tool-using turn: the model reads a file, then submits its result.
// While the tool call is in flight, OpenCode enqueues its own continuation into
// the same session and delivers it before the execution settles. The turn must
// keep observing and must not report a foreign inbox item.
test("a continuation OpenCode enqueues mid-turn does not end the turn", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	let requests = 0;

	await withFixture(
		(req: CompletionRequest) => {
			const prompt = JSON.stringify(
				req.messages.filter((m) => m.role === "user").at(-1)?.content ?? "",
			);
			requests++;
			if (prompt.includes("review the change") && requests === 1) {
				toolStarted.resolve();
				return releaseTool.promise.then(() =>
					callTool(req, "read", { path: "note.txt" }, "read-note"),
				);
			}
			if (requests === 2)
				return callTool(
					req,
					STRUCTURED_TOOL,
					{ value: "reviewed" },
					"submit-result",
				);
			return answer(req, "done");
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
							title: "Continuation",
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
							text: "review the change",
							delivery: "queue",
							metadata: scope.metadata,
						});
						const token =
							typeof scope.metadata?.archonTurn === "string"
								? scope.metadata.archonTurn
								: undefined;
						const turn = new ObservedTurn(session.id, inbox.id, schema, token);
						await withTimeout(
							toolStarted.promise,
							15_000,
							"the model did not start its tool call",
						);
						const continuation = await client.session.synthetic({
							sessionID: session.id,
							text: "OpenCode's own continuation",
							delivery: "steer",
						});
						releaseTool.resolve();
						const chunks: MessageChunk[] = [];
						let deliveredMidTurn = false;
						while (!turn.done) {
							const event = await withTimeout(
								events.next(),
								30_000,
								"the turn did not finish",
							);
							if (event.done) break;
							const wasDone = turn.done;
							if (
								event.value.type === "session.inbox.delivered" &&
								event.value.data.inboxID === continuation.id
							)
								deliveredMidTurn = !wasDone;
							chunks.push(...turn.accept(event.value));
						}
						const result = chunks.at(-1);
						if (result?.type !== "result")
							throw new Error("Missing terminal result");
						expect(deliveredMidTurn).toBe(true);
						expect(result.failure).toBeUndefined();
						expect(result.isError).toBeUndefined();
						expect(result.structuredOutput).toEqual({
							value: "reviewed",
						});
					},
				);
			} finally {
				releaseTool.resolve();
				abort.abort();
				await scope.cleanup();
			}
		},
	);
}, 60_000);
