import { expect, test } from "bun:test";
import type {
	SessionEventDurable,
	SessionInboxItem,
	V2Event,
} from "@opencode/client";
import { ClientError } from "@opencode/client";
import type { ValidateFunction } from "ajv";
import { STRUCTURED_TOOL } from "../src/constants";
import {
	aggregateUsage,
	compileOutputSchema,
	failureFromError,
	ObservedTurn,
} from "../src/events";

let seq = 0;
function event<T extends SessionEventDurable["type"]>(
	type: T,
	data: Extract<SessionEventDurable, { type: T }>["data"],
): Extract<SessionEventDurable, { type: T }> {
	const version =
		type === "session.tool.success" || type === "session.tool.failed" ? 2 : 1;
	return {
		type,
		data,
		id: String(++seq),
		created: seq,
		durable: { seq, version, aggregateID: data.sessionID },
	} as Extract<SessionEventDurable, { type: T }>;
}

const sessionID = "ses";
const assistantMessageID = "step";
const owner = { sessionID, assistantMessageID };
const model = { id: "group/model", providerID: "custom" };
const usage = {
	input: 11,
	output: 3,
	reasoning: 2,
	cache: { read: 5, write: 1 },
};
const deliver = (id = "submitted") =>
	event("session.inbox.delivered", { sessionID, inboxID: id });
const enqueue = (id: string, item: SessionInboxItem) =>
	event("session.inbox.enqueued", { sessionID, inboxID: id, item });
const start = (id = assistantMessageID) =>
	event("session.step.started", {
		sessionID,
		assistantMessageID: id,
		model,
		agent: "build",
		started: 1,
	});
const end = () => event("session.execution.succeeded", { sessionID });
const text = (str: string, id = assistantMessageID) =>
	event("session.text.ended", {
		sessionID,
		assistantMessageID: id,
		ordinal: 0,
		text: str,
	});
const begin = (schema?: Record<string, unknown>) => {
	const turn = new ObservedTurn(sessionID, "submitted", schema);
	turn.accept(deliver());
	turn.accept(start());
	return turn;
};
const inputStart = (id: string, name: string) =>
	event("session.tool.input.started", { ...owner, id, name });
const progress = (id: string, metadata: Record<string, unknown>) =>
	({
		type: "session.tool.progress",
		data: { ...owner, id, metadata },
		id: String(++seq),
		created: seq,
	}) as unknown as V2Event;
const called = (id: string, input: Record<string, unknown>) =>
	event("session.tool.called", { ...owner, id, input, executed: false });
const success = (id: string, output: string) =>
	event("session.tool.success", {
		...owner,
		id,
		executed: false,
		content: [{ type: "text", text: output }],
	});
const successWith = (
	id: string,
	output: string,
	metadata: Record<string, string>,
) =>
	event("session.tool.success", {
		...owner,
		id,
		executed: false,
		content: [{ type: "text", text: output }],
		metadata,
	});
const failure = (id: string, type: string) =>
	event("session.tool.failed", {
		...owner,
		id,
		executed: false,
		error: { type, message: "diagnostic" },
	});

test("only completed blocks and assistant steps belonging to the submitted inbox contribute", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	const finish = event("session.step.ended", {
		...owner,
		cost: 0.25,
		tokens: usage,
		finish: "tool-calls",
	});
	const thought = event("session.reasoning.ended", {
		...owner,
		ordinal: 0,
		text: "plan",
	});
	const chunks = [
		deliver("old"),
		start("old"),
		text("old answer", "old"),
		end(),
		deliver(),
		start(),
		text("late", "old"),
		event("session.text.ended", {
			...owner,
			sessionID: "other",
			ordinal: 0,
			text: "foreign",
		}),
		thought,
		thought,
		finish,
		finish,
		start("second"),
		text("answer", "second"),
		event("session.step.ended", {
			sessionID,
			assistantMessageID: "second",
			cost: 0.5,
			tokens: usage,
			finish: "stop",
		}),
		end(),
		end(),
	].flatMap((e) => turn.accept(e));
	expect(chunks).toEqual([
		{ type: "agent_thought_chunk", text: "plan" },
		{ type: "agent_message_chunk", text: "answer" },
		{
			type: "result",
			sessionId: sessionID,
			text: "answer",
			tokens: {
				input: 34,
				output: 10,
				calls: ["step", "second"].map(() => ({
					model: model.id,
					provider: model.providerID,
					input: 17,
					output: 5,
					cacheRead: 5,
					cacheWrite: 1,
				})),
				total: 44,
				cacheRead: 10,
				cacheWrite: 2,
				cost: 0.75,
			},
			cost: 0.75,
			resolvedModel: { id: `${model.providerID}/${model.id}` },
			stopReason: "end_turn",
		},
	]);
	expect(turn.done).toBe(true);
});

test("tool inputs and terminal statuses survive a stream cut and reused native call IDs", () => {
	const turn = begin();
	const ok = success("one", "x".repeat(16_385));
	const chunks = [
		inputStart("one", "read"),
		called("one", { path: "x" }),
		ok,
		ok,
		inputStart("two", "shell"),
		called("two", {}),
		failure("two", "tool.execution"),
		inputStart("three", "read"),
		failure("three", "aborted"),
		start("second"),
		event("session.tool.input.started", {
			sessionID,
			assistantMessageID: "second",
			id: "one",
			name: "read",
		}),
		event("session.tool.called", {
			sessionID,
			assistantMessageID: "second",
			id: "one",
			input: {},
			executed: false,
		}),
	].flatMap((e) => turn.accept(e));
	chunks.push(...turn.close({ class: "transient", evidence: "Closed stream" }));
	expect(
		chunks
			.filter((c) => c.type === "tool_call")
			.map((c) => [c.name, c.rawInput]),
	).toEqual([
		["read", { path: "x" }],
		["shell", {}],
		["read", undefined],
		["read", {}],
	]);
	const updates = chunks.filter((c) => c.type === "tool_call_update");
	expect(updates.map((c) => c.status)).toEqual([
		"completed",
		"failed",
		"cancelled",
		"cancelled",
	]);
	expect(updates[0]?.outputTruncated).toBe(true);
	expect(updates[0]?.output?.length).toBe(16_384);
	expect(updates[1]?.output).toBe("diagnostic");
	expect(new Set(updates.map((c) => c.toolCallId)).size).toBe(4);
});

const answerSchema = {
	type: "object",
	properties: { answer: { type: "integer" } },
	required: ["answer"],
	additionalProperties: false,
};
test("only a successful result tool takes precedence over final text", () => {
	for (const [input, status, expected] of [
		[{ answer: 42 }, "completed", 42],
		[{ answer: "bad" }, "completed", undefined],
		[{ answer: 42 }, "failed", 88],
	] as const) {
		const turn = begin(answerSchema);
		for (const e of [
			inputStart("read", "read"),
			called("read", { answer: 100 }),
			success("read", "ordinary"),
			text('{"answer":42}'),
			inputStart("out", "archon_submit_result"),
			called("out", input),
			status === "completed"
				? success("out", "recorded")
				: failure("out", "tool.execution"),
		])
			turn.accept(e);
		turn.accept(start("post-tool"));
		turn.accept(text('{"answer":88}', "post-tool"));
		const [result] = turn.accept(end());
		expect(result).toMatchObject(
			expected !== undefined
				? { type: "result", structuredOutput: { answer: expected } }
				: { type: "result", isError: true, failure: { class: "schema_unmet" } },
		);
	}
});

test("a failed archon_submit_result leaves the final fenced answer eligible for validation", () => {
	const secret = crypto.randomUUID();
	for (const [body, valid] of [
		['```json\n{"complete":true}\n```', true],
		['```json { "complete": true } ```', true],
		['```json\n{"complete":"true"}\n```', false],
		["not JSON", false],
	] as const) {
		const turn = begin({
			type: "object",
			properties: { complete: { type: "boolean" } },
			required: ["complete"],
		});
		turn.accept(inputStart("submit", STRUCTURED_TOOL));
		turn.accept(called("submit", { complete: true }));
		const update = turn.accept(
			event("session.tool.failed", {
				...owner,
				id: "submit",
				executed: false,
				error: { type: "unknown", message: secret },
			}),
		);
		turn.accept(start("final"));
		turn.accept(text(body, "final"));
		const result = turn.accept(end())[0];
		if (!valid) {
			expect(result).toMatchObject({ failure: { class: "schema_unmet" } });
			expect(result).not.toHaveProperty("structuredOutput");
		} else
			expect(result).toMatchObject({ structuredOutput: { complete: true } });
		expect(update[0]).toMatchObject({
			status: "failed",
			output: expect.stringContaining(STRUCTURED_TOOL),
		});
		expect(JSON.stringify(update)).not.toContain(secret);
	}
});

test("only the last assistant step can supply a complete JSON result", () => {
	for (const body of [
		' {"answer":42} ',
		'```json\n{"answer":42}\n```',
		'Here is {"answer":42}',
		'Review complete.\n{"answer":42}',
		'All checks passed.\n```json\n{"answer":42}\n```',
	]) {
		const turn = begin(answerSchema);
		turn.accept(text("Checking first."));
		turn.accept(inputStart("read", "read"));
		turn.accept(called("read", {}));
		turn.accept(success("read", '{"answer":1}'));
		turn.accept(start("final"));
		turn.accept(text(body, "final"));
		turn.accept(text('{"answer":0}'));
		expect(turn.accept(end())[0]).toMatchObject({
			structuredOutput: { answer: 42 },
			text: `Checking first.${body}{"answer":0}`,
		});
	}
});

test("missing, unparseable and schema-invalid answers give distinct safe diagnostics", () => {
	const secret = crypto.randomUUID();
	const evidence = new Set<string>();
	for (const body of ["", secret, JSON.stringify({ answer: secret })]) {
		const turn = begin(answerSchema);
		turn.accept(text(body));
		const result = turn.accept(end()).at(-1);
		if (result?.type !== "result" || result.failure?.class !== "schema_unmet")
			throw Error("Expected schema failure");
		expect(result.failure.evidence).not.toContain(secret);
		evidence.add(result.failure.evidence);
	}
	expect(evidence.size).toBe(3);
});

test("a JSON answer may span completed text blocks but cannot include unconfirmed deltas", () => {
	for (const complete of [true, false]) {
		const turn = begin(answerSchema);
		turn.accept(text('{"answer":'));
		turn.accept({
			type: "session.text.delta",
			id: String(++seq),
			created: seq,
			data: { ...owner, ordinal: 1, delta: "42}" },
		});
		if (complete)
			turn.accept(
				event("session.text.ended", { ...owner, ordinal: 1, text: "43}" }),
			);
		expect(turn.accept(end()).at(-1)).toMatchObject(
			complete
				? { structuredOutput: { answer: 43 } }
				: { isError: true, failure: { class: "schema_unmet" } },
		);
	}
});

test("text recovery rejects stale, ambiguous, incomplete and schema-invalid answers", () => {
	for (const body of [
		"",
		"oops",
		'{"answer":"42"}',
		'{"answer":42,"other":1}',
		'Review complete.\n{"answer":"42"}',
		'Review complete.\n{"wrapper":{"answer":42}',
		'Review complete.\n```js\n{"answer":42}\n```',
		'Review complete.\n```json\n{"answer":42}',
		'null\n{"answer":42}',
		'1e5\n{"answer":42}',
		'Here is my answer.\n42\n{"answer":42}',
		'"example"\n{"answer":42}',
		'Here is {"answer":42} with trailing text',
		'Example {"answer":1}\n{"answer":42}',
		'{"answer":1}\n```json\n{"answer":42}\n```',
		'```json\n{"answer":1}\n```\n```json\n{"answer":42}\n```',
		'```js\n{"answer":42}\n```',
		'```json\n{"answer":42}',
		'Review complete.\n[{"answer":42}',
		'{"answer":42}{}',
		'{"answer":',
		"null",
		'[{"answer":42}]',
	]) {
		const turn = begin(answerSchema);
		turn.accept(text('{"answer":1}'));
		turn.accept(start("final"));
		turn.accept(
			event("session.reasoning.ended", {
				sessionID,
				assistantMessageID: "final",
				ordinal: 0,
				text: '{"answer":2}',
			}),
		);
		turn.accept(text(body, "final"));
		const result = turn.accept(end())[0];
		expect(result).toMatchObject({
			isError: true,
			failure: { class: "schema_unmet" },
		});
		expect(result).not.toHaveProperty("structuredOutput");
	}
});

test("an output limit on the final step invalidates even a submitted result", () => {
	for (const finish of ["length", "stop"] as const) {
		const turn = begin(answerSchema);
		turn.accept(inputStart("out", STRUCTURED_TOOL));
		turn.accept(called("out", { answer: 42 }));
		turn.accept(success("out", "recorded"));
		turn.accept(start("final"));
		turn.accept(
			event("session.step.ended", {
				sessionID,
				assistantMessageID: "final",
				finish,
				tokens: usage,
				cost: 1,
			}),
		);
		const result = turn.accept(end())[0];
		if (finish === "length") {
			expect(result).toMatchObject({
				cost: 1,
				stopReason: "max_tokens",
				isError: true,
				failure: { class: "schema_unmet" },
			});
			expect(result).not.toHaveProperty("structuredOutput");
		} else
			expect(result).toMatchObject({
				stopReason: "end_turn",
				structuredOutput: { answer: 42 },
			});
	}
});

test("a non-final stop or interruption cannot promote valid text", () => {
	for (const finish of ["length", "content-filter", "tool-calls"] as const) {
		const turn = begin(answerSchema);
		turn.accept(text('{"answer":42}'));
		turn.accept(
			event("session.step.ended", { ...owner, finish, tokens: usage, cost: 1 }),
		);
		expect(turn.accept(end())[0]).toMatchObject({
			cost: 1,
			failure: { class: "schema_unmet" },
		});
	}
	const turn = begin(answerSchema);
	turn.accept(text('{"answer":42}'));
	expect(
		turn.accept(
			event("session.execution.interrupted", { sessionID, reason: "user" }),
		)[0],
	).toMatchObject({ isError: true, stopReason: "cancelled" });
	expect(turn.accept(end())).toEqual([]);
});

test("V2 typed errors control failure class and retain the cost of partial work", () => {
	const turn = begin();
	turn.accept(
		event("session.step.ended", {
			...owner,
			cost: 1,
			tokens: usage,
			finish: "tool-calls",
		}),
	);
	turn.accept(start("unmetered"));
	const error = {
		type: "provider.rate-limit",
		status: 429,
		message: "Wait",
		retryAfterMs: 500,
	};
	turn.accept(
		event("session.step.failed", {
			sessionID,
			assistantMessageID: "unmetered",
			error,
			cost: 0.25,
		}),
	);
	const [result] = turn.accept(
		event("session.execution.failed", { sessionID, error }),
	);
	expect(result).toMatchObject({
		type: "result",
		isError: true,
		cost: 1.25,
		tokens: {
			input: 17,
			output: 5,
			cacheRead: 5,
			cacheWrite: 1,
			cost: 1,
			callsPartial: true,
		},
		failure: {
			class: "rate_limited",
			evidence: "OpenCode rate limit exceeded (provider.rate-limit, HTTP 429)",
			retryAfterMs: 500,
		},
	});
	expect(result).not.toHaveProperty("tokens.total");
	const auth = begin();
	expect(
		auth.accept(
			event("session.execution.failed", {
				sessionID,
				error: { type: "provider.auth", message: "Denied" },
			}),
		)[0],
	).toMatchObject({ failure: { class: "auth" } });
});

test("only a delivered turn can reject its own permission request, once", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	const request = { sessionID, id: "perm", action: "read", resources: ["x"] };
	expect(turn.takePermission(request)).toBe(false);
	turn.accept(deliver());
	turn.accept(start());
	turn.accept(inputStart("call", "read"));
	const source = {
		type: "tool" as const,
		messageID: assistantMessageID,
		id: "call",
	};
	expect(turn.takePermission({ ...request, sessionID: "other" })).toBe(false);
	expect(
		turn.takePermission({
			...request,
			source: { ...source, messageID: "other" },
		}),
	).toBe(false);
	expect(() => turn.takePermission({ ...request, source, id: "" })).toThrow(
		/permission ID/,
	);
	expect(turn.takePermission({ ...request, source })).toBe(true);
	expect(turn.takePermission({ ...request, source })).toBe(false);
	turn.accept(failure("call", "permission.rejected"));
	expect(turn.takePermission({ ...request, id: "late", source })).toBe(false);
	expect(turn.takePermission({ ...request, id: "other" })).toBe(true);
	turn.accept(end());
	expect(turn.takePermission({ ...request, id: "later" })).toBe(false);
});

test("agent accounting keeps observed costs and omits incomplete totals", () => {
	expect(
		aggregateUsage([
			{
				tokens: { input: 1, output: 2, total: 3, cost: 1, cacheRead: 0 },
				cost: 1,
			},
			{ cost: 0.25 },
		]),
	).toEqual({
		cost: 1.25,
		tokens: { input: 1, output: 2, cost: 1, cacheRead: 0 },
	});
	expect(
		aggregateUsage([
			{ tokens: { input: 1, output: 2, total: 3 }, cost: 1 },
			{ tokensUnknown: true },
		]),
	).toEqual({ cost: 1, tokensUnknown: true });
});

test("a broken stream flushes unfinished text and reasoning once and prefers a completed block's final text", () => {
	const turn = begin();
	const delta = (
		type: "session.reasoning.delta" | "session.text.delta",
		ordinal: number,
		value: string,
	) =>
		({
			type,
			id: String(++seq),
			created: seq,
			data: { ...owner, ordinal, delta: value },
		}) satisfies V2Event;
	const chunks = [
		delta("session.text.delta", 0, "superseded"),
		text("complete"),
		delta("session.reasoning.delta", 1, "reason"),
		delta("session.reasoning.delta", 1, "ing"),
		delta("session.text.delta", 1, "part"),
	].flatMap((e) => turn.accept(e));
	expect(chunks).toEqual([
		{ type: "heartbeat" },
		{ type: "agent_message_chunk", text: "complete" },
	]);
	chunks.push(
		...turn.close({ class: "transient", evidence: "connection closed" }),
	);
	expect(chunks.slice(2, 4)).toEqual([
		{ type: "agent_thought_chunk", text: "reasoning" },
		{ type: "agent_message_chunk", text: "part" },
	]);
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		text: "completepart",
		isError: true,
	});
});

test("a failure before this turn's prompt is delivered withdraws the queued prompt", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	const fail = () =>
		event("session.execution.failed", {
			sessionID,
			error: { type: "provider.no-route", message: "Route unavailable" },
		});
	// No prompt is queued yet, so another execution's failure is not ours.
	expect(turn.accept(fail())).toEqual([]);
	expect(turn.withdrawal).toBeUndefined();
	turn.accept(
		event("session.inbox.enqueued", {
			sessionID,
			inboxID: "submitted",
			item: { type: "user", payload: { text: "fixture" }, delivery: "queue" },
		}),
	);
	// The failed execution cannot be this turn's because its prompt never ran.
	expect(turn.accept(fail())).toEqual([]);
	expect(turn.done).toBe(false);
	const evidence = turn.withdrawal?.evidence ?? "";
	expect(turn.withdrawal?.class).toBe("unknown");
	expect(evidence).toMatch(/failed another prompt/u);
	expect(evidence).toMatch(/queued prompt/u);
});

test("an interrupted execution before delivery withdraws the queued prompt", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	turn.accept(
		event("session.inbox.enqueued", {
			sessionID,
			inboxID: "submitted",
			item: { type: "user", payload: { text: "fixture" }, delivery: "queue" },
		}),
	);
	expect(
		turn.accept(
			event("session.execution.interrupted", { sessionID, reason: "user" }),
		),
	).toEqual([]);
	expect(turn.done).toBe(false);
	const evidence = turn.withdrawal?.evidence ?? "";
	expect(turn.withdrawal?.class).toBe("unknown");
	expect(evidence).toMatch(/interrupted another execution/u);
});

test("a delivered failure is attributed as this turn's failure", () => {
	const turn = begin();
	expect(
		turn.accept(
			event("session.execution.failed", {
				sessionID,
				error: { type: "provider.no-route", message: "Route unavailable" },
			}),
		)[0],
	).toMatchObject({
		type: "result",
		failure: { class: "misconfigured" },
	});
	expect(turn.withdrawal).toBeUndefined();
});

test("the success case keeps the queued prompt for the next execution", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	turn.accept(
		event("session.inbox.enqueued", {
			sessionID,
			inboxID: "submitted",
			item: { type: "user", payload: { text: "fixture" }, delivery: "queue" },
		}),
	);
	const chunks = turn.accept(
		event("session.execution.succeeded", { sessionID }),
	);
	expect(chunks).toEqual([]);
	expect(turn.done).toBe(false);
	expect(turn.withdrawal).toBeUndefined();
	// The earlier success delivers this prompt next; it then runs normally.
	turn.accept(deliver());
	turn.accept(start());
	turn.accept(text("own result"));
	expect(turn.accept(end())[0]).toMatchObject({
		type: "result",
		text: "own result",
	});
});

test("another client's inbox item ends attribution and is named in the evidence", () => {
	const turn = begin();
	turn.accept(
		enqueue("unrelated", {
			type: "user",
			payload: { text: "typed into a terminal" },
			delivery: "queue",
		}),
	);
	expect(turn.accept(deliver("unrelated"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox unrelated, type: user, origin: another client)",
		],
	});
	expect(turn.accept(start("someone-else"))).toEqual([]);
	expect(turn.accept(text("unrelated answer", "someone-else"))).toEqual([]);
});

test("an unrecorded second delivery fails closed and says its origin is unknown", () => {
	const turn = begin();
	expect(turn.accept(deliver("mystery"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox mystery, origin: unrecorded)",
		],
	});
});

const childCreated = (id: string, parent = sessionID) =>
	event("session.created", {
		sessionID: id,
		parentID: parent,
		projectID: "project",
		location: { directory: "/work" },
		slug: "child",
		version: "2.4.3",
	});
const shellStarted = (
	id: string,
	shell: { sessionID?: string; callID?: string } = {},
) =>
	({
		type: "shell.created",
		data: {
			info: {
				id,
				status: "running",
				metadata: {
					sessionID: shell.sessionID ?? sessionID,
					...(shell.callID === undefined ? {} : { callID: shell.callID }),
				},
			},
		},
		id: String(++seq),
		created: seq,
	}) as unknown as V2Event;
const operatorShellStarted = (id: string) =>
	event("session.shell.started", {
		sessionID,
		shell: {
			id,
			status: "running",
			command: "echo operator",
			cwd: "/work",
			shell: "/bin/zsh",
			file: "/work/operator.out",
			metadata: { sessionID, background: true },
			time: { started: 1 },
		},
	});
const shellReport = (id: string, shellID: string) =>
	enqueue(id, {
		type: "synthetic",
		payload: {
			text: `<background-result kind="shell" id="${shellID}" state="completed">done</background-result>`,
			description: "sleep 5",
			metadata: {
				source: "shell",
				shellID,
				jobID: shellID,
				state: "completed",
			},
		},
		delivery: "steer",
	});
const childReport = (id: string, childID: string, source = "subagent") =>
	enqueue(id, {
		type: "synthetic",
		payload: {
			text: `<background-result kind="subagent" sessionID="${childID}">done</background-result>`,
			description: "child task",
			metadata: { source, childID, state: "completed" },
		},
		delivery: "steer",
	});
// Attribution keys off metadata (source "codemode" plus jobID), not the body
// tag: 2.4.x wraps the job output in <background-result>.
const codeModeReport = (id: string, jobID: string, state = "completed") =>
	enqueue(id, {
		type: "synthetic",
		payload: {
			text: `<background-result kind="codemode" id="${jobID}" state="${state}">done</background-result>`,
			description: "Script",
			metadata: { source: "codemode", jobID, state },
		},
		delivery: "steer",
	});
const backgroundedScript = (id: string, jobID: string) => [
	inputStart(id, "execute"),
	called(id, {
		code: 'const r = await tools.shell({ command: "sleep 5" }); return r;',
		background: true,
	}),
	successWith(
		id,
		`Script ${jobID} is still running; its result will arrive in this session.`,
		{ jobID },
	),
];

test("a report from a child session this turn started keeps the turn open", () => {
	const turn = begin();
	turn.accept(childCreated("child-1"));
	turn.accept(childReport("report", "child-1"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
	turn.accept(start("continued"));
	expect(turn.accept(text("after the child report", "continued"))).toEqual([
		{ type: "agent_message_chunk", text: "after the child report" },
	]);
	const chunks = turn.accept(end());
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		sessionId: sessionID,
		text: "after the child report",
	});
	expect(chunks.at(-1)).not.toHaveProperty("failure");
});

test("a report from a child reused by a subagent call keeps the turn open", () => {
	const turn = begin();
	turn.accept(inputStart("reuse", "subagent"));
	turn.accept(
		called("reuse", {
			agent: "explore",
			description: "ask again",
			prompt: "second question",
			sessionID: "child-existing",
		}),
	);
	turn.accept(
		successWith("reuse", "working in the background", {
			sessionID: "child-existing",
		}),
	);
	turn.accept(childReport("report", "child-existing"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
	turn.accept(start("continued"));
	expect(turn.accept(text("after reused child", "continued"))).toEqual([
		{ type: "agent_message_chunk", text: "after reused child" },
	]);
	const chunks = turn.accept(end());
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		text: "after reused child",
	});
	expect(chunks.at(-1)).not.toHaveProperty("failure");
});

test("a failed subagent call does not attribute the child it named", () => {
	const turn = begin();
	turn.accept(inputStart("reuse", "subagent"));
	turn.accept(
		called("reuse", {
			agent: "unavailable",
			description: "ask again",
			prompt: "second question",
			sessionID: "child-from-earlier-work",
		}),
	);
	turn.accept(progress("reuse", { sessionID: "child-from-earlier-work" }));
	turn.accept(failure("reuse", "Unknown agent"));
	turn.accept(childReport("report", "child-from-earlier-work"));
	expect(turn.accept(deliver("report"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified child report)",
		],
	});
});

test("only a subagent tool attributes a reused child session", () => {
	const turn = begin();
	turn.accept(inputStart("read", "read"));
	turn.accept(called("read", { sessionID: "not-a-child" }));
	turn.accept(successWith("read", "content", { sessionID: "not-a-child" }));
	turn.accept(childReport("report", "not-a-child"));
	expect(turn.accept(deliver("report"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified child report)",
		],
	});
});

test("a background shell job's report keeps the turn open", () => {
	const turn = begin();
	turn.accept(inputStart("bg", "shell"));
	turn.accept(
		called("bg", { command: "sleep 5; echo done", background: true }),
	);
	turn.accept(
		successWith("bg", "Command moved to the background", {
			status: "running",
			shellID: "sh-1",
		}),
	);
	turn.accept(shellReport("report", "sh-1"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
	turn.accept(start("continued"));
	expect(turn.accept(text("after the job", "continued"))).toEqual([
		{ type: "agent_message_chunk", text: "after the job" },
	]);
	const chunks = turn.accept(end());
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		text: "after the job",
	});
	expect(chunks.at(-1)).not.toHaveProperty("failure");
});

test("a foreground shell that times out is attributed like a background job", () => {
	const turn = begin();
	turn.accept(inputStart("timeout", "shell"));
	turn.accept(called("timeout", { command: "sleep 2", timeout: 100 }));
	turn.accept(
		successWith("timeout", "Command moved to the background", {
			status: "running",
			shellID: "sh-timeout",
		}),
	);
	turn.accept(shellReport("report", "sh-timeout"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
});

test("a Code Mode shell is attributed through its shell.created event", () => {
	const turn = begin();
	turn.accept(inputStart("code-mode-shell", "execute"));
	turn.accept(shellStarted("sh-code", { callID: "code-mode-shell" }));
	turn.accept(shellReport("report", "sh-code"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
});

test("a shell.created from another call is not attributed", () => {
	const turn = begin();
	turn.accept(inputStart("our-call", "execute"));
	turn.accept(shellStarted("sh-foreign", { callID: "another-call" }));
	turn.accept(shellReport("report", "sh-foreign"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("a shell.created without a call ID is attributed while execute is open", () => {
	const turn = begin();
	turn.accept(inputStart("exec", "execute"));
	turn.accept(shellStarted("sh-legacy"));
	turn.accept(shellReport("report", "sh-legacy"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
});

test("a shell.created without a call ID before prompt delivery is not attributed", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	turn.accept(shellStarted("sh-early"));
	turn.accept(deliver());
	turn.accept(start());
	turn.accept(shellReport("report", "sh-early"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("a shell.created without a call ID needs an open execute call", () => {
	const turn = begin();
	turn.accept(shellStarted("sh-idle"));
	turn.accept(shellReport("report", "sh-idle"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("an operator shell is excluded while execute is open", () => {
	const turn = begin();
	turn.accept(inputStart("exec", "execute"));
	turn.accept(operatorShellStarted("sh-operator"));
	turn.accept(shellStarted("sh-operator"));
	turn.accept(shellReport("report", "sh-operator"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: operator shell)",
		],
	});
});

test("an operator shell removes a shell that was already recorded", () => {
	const turn = begin();
	turn.accept(inputStart("exec", "execute"));
	turn.accept(shellStarted("sh-operator"));
	turn.accept(operatorShellStarted("sh-operator"));
	turn.accept(shellReport("report", "sh-operator"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: operator shell)",
		],
	});
});

test("a shell.created for a different session is not attributed", () => {
	const turn = begin();
	turn.accept(shellStarted("sh-other-session", { sessionID: "other" }));
	turn.accept(shellReport("report", "sh-other-session"));
	expect(turn.accept(deliver("report"))[0]).toMatchObject({
		type: "result",
		isError: true,
	});
});

test("a foreground shell call does not attribute a background job report", () => {
	const turn = begin();
	turn.accept(inputStart("fg", "shell"));
	turn.accept(called("fg", { command: "sleep 5" }));
	turn.accept(
		successWith("fg", "Command finished", { shellID: "sh-foreground" }),
	);
	turn.accept(shellReport("report", "sh-foreground"));
	expect(turn.accept(deliver("report"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("a failed background shell call does not attribute its job", () => {
	const turn = begin();
	turn.accept(inputStart("bg", "shell"));
	turn.accept(called("bg", { command: "sleep 5", background: true }));
	turn.accept(failure("bg", "shell.execution"));
	turn.accept(shellReport("report", "sh-failed"));
	expect(turn.accept(deliver("report"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("a backgrounded Code Mode job's report keeps the turn open", () => {
	const turn = begin();
	for (const e of backgroundedScript("bg-script", "cm-1")) turn.accept(e);
	turn.accept(codeModeReport("report", "cm-1"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
	turn.accept(start("continued"));
	expect(turn.accept(text("after the job", "continued"))).toEqual([
		{ type: "agent_message_chunk", text: "after the job" },
	]);
	const chunks = turn.accept(end());
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		text: "after the job",
	});
	expect(chunks.at(-1)).not.toHaveProperty("failure");
});

test("a Code Mode job report from another job is not attributed", () => {
	const turn = begin();
	for (const e of backgroundedScript("bg-script", "cm-1")) turn.accept(e);
	turn.accept(codeModeReport("report", "cm-foreign"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("a foreground Code Mode execute does not attribute a job report", () => {
	const turn = begin();
	turn.accept(inputStart("fg-script", "execute"));
	turn.accept(called("fg-script", { code: "return 1 + 1;" }));
	turn.accept(success("fg-script", "2"));
	turn.accept(codeModeReport("report", "cm-foreground"));
	expect(turn.accept(deliver("report")).at(-1)).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified background job)",
		],
	});
});

test("an errored Code Mode job report from this turn's job keeps the turn open", () => {
	const turn = begin();
	for (const e of backgroundedScript("bg-script", "cm-1")) turn.accept(e);
	turn.accept(codeModeReport("report", "cm-1", "error"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
});

test("a background job report after the first result keeps that result final", () => {
	const schema = {
		type: "object",
		properties: { answer: { type: "integer" } },
		required: ["answer"],
		additionalProperties: false,
	};
	const turn = begin(schema);
	for (const e of [
		inputStart("bg", "shell"),
		called("bg", { command: "sleep 5", background: true }),
		successWith("bg", "Command moved to the background", {
			status: "running",
			shellID: "sh-1",
		}),
		inputStart("out", STRUCTURED_TOOL),
		called("out", { answer: 1 }),
		success("out", "recorded"),
	])
		turn.accept(e);
	turn.accept(shellReport("report", "sh-1"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	expect(turn.done).toBe(false);
	expect(turn.accept(end())[0]).toMatchObject({
		type: "result",
		structuredOutput: { answer: 1 },
	});
});

test("a synthetic naming a child this turn did not start fails as unverified", () => {
	const turn = begin();
	turn.accept(childCreated("child-of-another-parent", "another-parent"));
	turn.accept(childReport("report", "child-of-another-parent"));
	expect(turn.accept(deliver("report"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox report, type: synthetic, origin: unverified child report)",
		],
	});
	const unrecorded = begin();
	expect(unrecorded.accept(deliver("unknown-child"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox unknown-child, origin: unrecorded)",
		],
	});
});

test("an unattributed synthetic, compaction or move delivery ends the turn", () => {
	for (const [id, item] of [
		[
			"synthetic",
			{ type: "synthetic", payload: { text: "continue" }, delivery: "steer" },
		],
		["compact", { type: "compaction", payload: {}, delivery: "queue" }],
		[
			"move",
			{
				type: "move",
				payload: { location: {}, projectID: "p" },
				delivery: "queue",
			},
		],
	] as const) {
		const turn = begin();
		turn.accept(enqueue(id, item as SessionInboxItem));
		expect(turn.accept(deliver(id))[0]).toMatchObject({
			type: "result",
			isError: true,
			errors: [
				`OpenCode delivered another inbox item during this turn (inbox ${id}, type: ${item.type}, origin: unattributed)`,
			],
		});
		expect(turn.done).toBe(true);
	}
});

test("the first successful structured submission stays final", () => {
	const schema = {
		type: "object",
		properties: { answer: { type: "integer" } },
		required: ["answer"],
		additionalProperties: false,
	};
	const turn = begin(schema);
	for (const [id, input] of [
		["out-first", { answer: 1 }],
		["out-retry", { answer: 2 }],
	] as const) {
		turn.accept(inputStart(id, STRUCTURED_TOOL));
		turn.accept(called(id, input));
		turn.accept(success(id, "recorded"));
	}
	expect(turn.accept(end())[0]).toMatchObject({
		type: "result",
		structuredOutput: { answer: 1 },
	});
	expect(turn.accept(end())).toEqual([]);
});

test("a prompt tagged with this turn's token is the plugin's own retry and is accepted", () => {
	const turn = new ObservedTurn(
		sessionID,
		"submitted",
		undefined,
		"turn-token",
	);
	turn.accept(deliver());
	turn.accept(start());
	turn.accept(
		enqueue("retry", {
			type: "user",
			payload: { text: "same prompt", metadata: { archonTurn: "turn-token" } },
			delivery: "queue",
		}),
	);
	expect(turn.accept(deliver("retry"))).toEqual([]);
	expect(turn.done).toBe(false);
});

test("an untagged user item still fails after an accepted child report", () => {
	const turn = begin();
	turn.accept(childCreated("child-1"));
	turn.accept(childReport("report", "child-1"));
	expect(turn.accept(deliver("report"))).toEqual([]);
	turn.accept(
		enqueue("foreign", {
			type: "user",
			payload: { text: "another client" },
			delivery: "queue",
		}),
	);
	expect(turn.accept(deliver("foreign"))[0]).toMatchObject({
		type: "result",
		isError: true,
		errors: [
			"OpenCode delivered another inbox item during this turn (inbox foreign, type: user, origin: another client)",
		],
	});
});

test("native RPC error tags distinguish missing models, rejected credentials and vendor throttling without HTTP status", () => {
	expect(
		failureFromError({
			_tag: "ModelNotFoundError",
			providerID: "custom",
			modelID: "missing",
			message: "Not found",
		}),
	).toEqual({
		class: "misconfigured",
		evidence: "OpenCode rejected the provider configuration or request",
	});
	expect(
		failureFromError({
			_tag: "ProviderRequestError",
			providerID: "custom",
			reason: "authentication",
			message: "Invalid account",
		}),
	).toEqual({ class: "auth", evidence: "OpenCode authentication failed" });
	expect(
		failureFromError({
			_tag: "ProviderRequestError",
			providerID: "custom",
			reason: "overloaded",
			message: "Try later",
			retryAfterMs: 1000,
		}),
	).toEqual({
		class: "overloaded",
		evidence: "OpenCode provider overloaded",
		retryAfterMs: 1000,
	});
	expect(failureFromError(new Error("looks like HTTP 429"))).toEqual({
		class: "unknown",
		evidence: "looks like HTTP 429",
	});
});

test("events with no attributable data leave the current turn untouched", () => {
	const turn = begin();
	for (const data of [null, 0, "invalid"]) {
		const malformed = { ...end(), data } as unknown as V2Event;
		expect(turn.accept(malformed)).toEqual([]);
	}
	expect(turn.accept(end())[0]).toMatchObject({
		type: "result",
		sessionId: sessionID,
	});
});

test("HTTP throttling refines transport failures while provider quota remains distinct", () => {
	expect(
		failureFromError({
			type: "provider.transport",
			status: 429,
			message: "Throttle",
		}).class,
	).toBe("rate_limited");
	expect(
		failureFromError({ type: "provider.transport", message: "Network" }).class,
	).toBe("transient");
	expect(
		failureFromError({ type: "provider.quota", status: 429, message: "Quota" })
			.class,
	).toBe("quota_exhausted");
});

test("string formats are validated instead of failing compilation", () => {
	const schema = {
		type: "object",
		properties: { at: { type: "string", format: "date-time" } },
		required: ["at"],
		additionalProperties: false,
	};
	for (const [input, valid] of [
		[{ at: "2026-12-01T15:00:00Z" }, true],
		[{ at: "2026-12-01" }, false],
		[{ at: "not-a-date" }, false],
	] as const) {
		const turn = begin(schema);
		for (const e of [
			inputStart("out", "archon_submit_result"),
			called("out", input),
			success("out", "recorded"),
		])
			turn.accept(e);
		const [result] = turn.accept(end());
		expect(result).toMatchObject(
			valid
				? { type: "result", structuredOutput: { at: "2026-12-01T15:00:00Z" } }
				: { type: "result", isError: true, failure: { class: "schema_unmet" } },
		);
	}
});

test("formats compile under the draft 2020-12 dialect", () => {
	const validate = compileOutputSchema({
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		properties: { at: { type: "string", format: "date-time" } },
		required: ["at"],
	});
	expect(validate({ at: "2026-12-01T15:00:00Z" })).toBe(true);
	expect(validate({ at: "2026-12-01" })).toBe(false);
});

test("a format this process cannot enforce refuses the schema", () => {
	expect(() =>
		compileOutputSchema({
			type: "object",
			properties: { at: { type: "string", format: "made-up" } },
			required: ["at"],
		}),
	).toThrow(/unknown format/u);
});

test("near-miss values that the strict formats forbid fail the turn", () => {
	const observe = (
		schema: Record<string, unknown>,
		input: Record<string, unknown>,
	) => {
		const turn = begin(schema);
		for (const e of [
			inputStart("out", "archon_submit_result"),
			called("out", input),
			success("out", "recorded"),
		])
			turn.accept(e);
		return turn.accept(end())[0];
	};
	const dateTime = {
		type: "object",
		properties: { at: { type: "string", format: "date-time" } },
		required: ["at"],
		additionalProperties: false,
	};
	for (const [at, valid] of [
		["2026-12-01T15:00:00+08:00", true],
		["2028-02-29T15:00:00Z", true],
		// RFC 3339 §5.7: a leap second is valid only where it falls at 23:59:60 UTC on a
		// date the IERS announced, so the offset has to be applied before deciding.
		["1998-12-31T23:59:60Z", true],
		["1990-12-31T15:59:60-08:00", true],
		// 07:59:60+08:00 on the 1st is 23:59:60 UTC on the 31st.
		["1991-01-01T07:59:60+08:00", true],
		["1990-12-31T23:59:60-08:00", false],
		["2024-02-15T23:59:60Z", false],
		["2017-01-01T23:59:60Z", false],
		["2026-12-01T23:58:60Z", false],
		["2026-12-01T23:59:61Z", false],
		// Second fractions are open-ended in RFC 3339.
		["1985-04-12T00:59:59.999999999999999Z", true],
		// Calendar validity stays part of the format: 2026 is not a leap year.
		["2026-02-29T15:00:00Z", false],
		// Time bounds are part of the grammar, including next to a leap second.
		["2026-12-01T24:00:00Z", false],
		["2016-12-31T24:59:60+01:00", false],
		["1985-04-12T23:60:00+00:01", false],
		["2026-12-01T15:00:00+24:00", false],
		// RFC 3339 §5.6 requires the colon; a bare hour or compact offset is not a time.
		["2026-12-01T15:00:00+08", false],
		["2026-12-01T15:00:00+0800", false],
	])
		expect(observe(dateTime, { at })).toMatchObject(
			valid
				? { type: "result", structuredOutput: { at } }
				: { type: "result", isError: true, failure: { class: "schema_unmet" } },
		);
	const time = {
		type: "object",
		properties: { t: { type: "string", format: "time" } },
		required: ["t"],
		additionalProperties: false,
	};
	for (const [t, valid] of [
		["15:00:00+08:00", true],
		["15:00:00+0800", false],
		["24:00:00Z", false],
		["99:00:00Z", false],
		["23:60:00+00:01", false],
		// A `time` has no date to anchor a leap second, so it cannot carry one.
		["23:59:60Z", false],
		["15:59:60-08:00", false],
	])
		expect(observe(time, { t })).toMatchObject(
			valid
				? { type: "result", structuredOutput: { t } }
				: { type: "result", isError: true, failure: { class: "schema_unmet" } },
		);
	// JSON Schema 2020-12 §7.3.5 defines `uuid` as a bare UUID, not a URN.
	const uuid = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		properties: { id: { type: "string", format: "uuid" } },
		required: ["id"],
		additionalProperties: false,
	};
	for (const [id, valid] of [
		["123e4567-e89b-12d3-a456-426614174000", true],
		["123E4567-E89B-12D3-A456-426614174000", true],
		["urn:uuid:123e4567-e89b-12d3-a456-426614174000", false],
	])
		expect(observe(uuid, { id })).toMatchObject(
			valid
				? { type: "result", structuredOutput: { id } }
				: { type: "result", isError: true, failure: { class: "schema_unmet" } },
		);
});

test("the applicable JSON Schema test-suite format cases hold", () => {
	// Cases from the official suite (validation/tests/format-date-time.json,
	// format-time.json, format-uuid.json). Included groups are the assertion-mode ones
	// for the drafts this package targets: unversioned date-time, draft-07-and-later
	// time, and 2019-09-and-later uuid. The annotation-only groups expect formats to
	// accept anything (this validator asserts them); the `=3`, `9999` and RFC 9557
	// groups describe later drafts.
	const cases: [string, string, boolean][] = [
		["date-time", "1963-06-19T08:30:06.283185Z", true],
		["date-time", "1963-06-19T08:30:06Z", true],
		["date-time", "1937-01-01T12:00:27.87+00:20", true],
		["date-time", "1990-12-31T15:59:50.123-08:00", true],
		["date-time", "1998-12-31T23:59:60Z", true],
		["date-time", "1998-12-31T15:59:60.123-08:00", true],
		["date-time", "1998-12-31T23:59:61Z", false],
		["date-time", "1998-12-31T23:58:60Z", false],
		["date-time", "1998-12-31T22:59:60Z", false],
		["date-time", "1990-02-31T15:59:59.123-08:00", false],
		["date-time", "1990-12-31T15:59:59-24:00", false],
		["date-time", "1963-06-19T08:30:06.28123+01:00Z", false],
		["date-time", "1990-12-31T24:00:00Z", false],
		["date-time", "1990-12-31T15:60:00Z", false],
		["date-time", "1990-12-31T10:00:00+10:60", false],
		["date-time", "06/19/1963 08:30:06 PST", false],
		["date-time", "1963-06-19t08:30:06.283185z", true],
		["date-time", "2013-350T01:01:01", false],
		["date-time", "1963-6-19T08:30:06.283185Z", false],
		["date-time", "1963-06-1T08:30:06.283185Z", false],
		["date-time", "1963-06-1৪T00:00:00Z", false],
		["date-time", "1963-06-11T0৪:00:00Z", false],
		["date-time", "+11963-06-19T08:30:06.283185Z", false],
		["date-time", "1985-04-12T23:20:50+01", false],
		["date-time", "2016-12-31T24:59:60+01:00", false],
		["date-time", "1985-04-12T00:59:59.999999999999999Z", true],
		["date-time", "1985-04-12T23:20:50Z\n", false],
		["date-time", "1985-04-12T23:20Z", false],
		["date-time", "1985-04-12T23:20:50Ztail", false],
		["date-time", "1985-04-12T23:60:00+00:01", false],
		["date-time", "2021-02-28T00:00:00Z", true],
		["date-time", "2020-02-30T00:00:00Z", false],
		["date-time", "2021-02-29T00:00:00Z", false],
		["date-time", "2020-02-29T00:00:00Z", true],
		["date-time", "0100-02-29T00:00:00Z", false],
		["date-time", "0400-02-29T00:00:00Z", true],
		["date-time", "2100-02-29T00:00:00Z", false],
		["date-time", "1985-04-12T23:20:50.Z", false],
		["date-time", "1985-04-12T23:20:50,5Z", false],
		["date-time", " 1985-04-12T23:20:50Z", false],
		["date-time", "1985-04-12T23:20:50Z ", false],
		["time", "08:30:06Z", true],
		["time", "008:030:006Z", false],
		["time", "8:3:6Z", false],
		["time", "8:0030:6Z", false],
		["time", "23:20:50.52Z", true],
		["time", "08:30:06.283185Z", true],
		["time", "08:30:06+00:20", true],
		["time", "08:30:06-08:00", true],
		["time", "12:34:56-00:00", true],
		["time", "08:30:06-8:000", false],
		["time", "08:30:06z", true],
		["time", "24:00:00Z", false],
		["time", "00:60:00Z", false],
		["time", "00:00:61Z", false],
		["time", "01:02:03+24:00", false],
		["time", "01:02:03+00:60", false],
		["time", "01:02:03Z+00:30", false],
		["time", "08:30:06 PST", false],
		["time", "01:01:01,1111", false],
		["time", "12:00:00", false],
		["time", "12:00:00.52", false],
		["time", "1২:00:00Z", false],
		["time", "08:30:06#00:20", false],
		["time", "ab:cd:ef", false],
		["time", "2020-11-28T23:55:45Z", false],
		["time", "08:30:06+0130", false],
		["time", "08:30:06+01", false],
		["time", "08:30:06Z\n", false],
		["time", "24:59:00+01:00", false],
		["time", "23:60:00+00:01", false],
		["time", "00:59:59.999999999999999Z", true],
		["time", "08:30:06.Z", false],
		["time", "12:00Z", false],
		["time", "08:30:06,5Z", false],
		["time", " 08:30:06Z", false],
		["time", "08:30:06Z ", false],
		["uuid", "2EB8AA08-AA98-11EA-B4AA-73B441D16380", true],
		["uuid", "2eb8aa08-aa98-11ea-b4aa-73b441d16380", true],
		["uuid", "2eb8aa08-AA98-11ea-B4Aa-73B441D16380", true],
		["uuid", "00000000-0000-0000-0000-000000000000", true],
		["uuid", "2eb8aa08-aa98-11ea-b4aa-73b441d1638", false],
		["uuid", "2eb8aa08-aa98-11ea-73b441d16380", false],
		["uuid", "2eb8aa08-aa98-11ea-b4ga-73b441d16380", false],
		["uuid", "2eb8aa08aa9811eab4aa73b441d16380", false],
		["uuid", "2eb8aa08aa98-11ea-b4aa73b441d16380", false],
		["uuid", "2eb8-aa08-aa98-11ea-b4aa73b44-1d16380", false],
		["uuid", "2eb8aa08aa9811eab4aa73b441d16380----", false],
		["uuid", "2eb8aa0-8aa98-11e-ab4aa7-3b441d16380", false],
		["uuid", "98d80576-482e-427f-8434-7f86890ab222", true],
		["uuid", "99c17cbb-656f-564a-940f-1a4568f03487", true],
		["uuid", "99c17cbb-656f-664a-940f-1a4568f03487", true],
		["uuid", "99c17cbb-656f-f64a-940f-1a4568f03487", true],
		["uuid", "urn:uuid:2eb8aa08-aa98-11ea-b4aa-73b441d16380", false],
		["uuid", "{2eb8aa08-aa98-11ea-b4aa-73b441d16380}", false],
		["uuid", "2eb8aa08-aa98-11ea-b4aa-73b441d16380-", false],
		["uuid", "২eb8aa08-aa98-11ea-b4aa-73b441d16380", false],
		["uuid", "2eb8aa08-aa98-11ea-b4aa-73b441d1_380", false],
		["uuid", "2eb8aa08-aa98-11ea-b4aa-73b441d16380\n", false],
		["uuid", "2eb8aa08-aa98-11ea-f4aa-73b441d16380", true],
	];
	const expected: Record<string, number> = {
		"date-time": 41,
		time: 36,
		uuid: 23,
	};
	for (const format of ["date-time", "time", "uuid"]) {
		const matching = cases.filter((c) => c[0] === format);
		// A filter that silently matches nothing would leave this loop untested.
		expect({ format, count: matching.length }).toEqual({
			format,
			count: expected[format],
		});
		const validate = compileOutputSchema({
			type: "object",
			properties: { v: { type: "string", format } },
			required: ["v"],
		});
		for (const [name, value, valid] of matching)
			expect({ name, value, valid, actual: validate({ v: value }) }).toEqual({
				name,
				value,
				valid,
				actual: valid,
			});
	}
	expect(cases).toHaveLength(100);
});

test("bound keywords this package does not support fail before inference", () => {
	for (const keyword of [
		"formatMinimum",
		"formatMaximum",
		"formatExclusiveMinimum",
		"formatExclusiveMaximum",
	])
		expect(() =>
			compileOutputSchema({
				type: "object",
				properties: {
					at: {
						type: "string",
						format: "date-time",
						[keyword]: "2026-01-01T00:00:00Z",
					},
				},
				required: ["at"],
			}),
		).toThrow(new RegExp(`unknown keyword: "${keyword}"`, "u"));
});

test("a throwing validator produces one terminal result with the original error", () => {
	const turn = new ObservedTurn(sessionID, "submitted", (() => {
		throw new Error("validator exploded");
	}) as unknown as ValidateFunction);
	turn.accept(deliver());
	turn.accept(start());
	turn.accept(inputStart("out", STRUCTURED_TOOL));
	turn.accept(called("out", { answer: 1 }));
	turn.accept(success("out", "recorded"));
	const chunks = turn.accept(end());
	expect(chunks.filter((chunk) => chunk.type === "result")).toHaveLength(1);
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		isError: true,
		failure: {
			class: "unknown",
			evidence: expect.stringContaining("validator exploded"),
		},
	});
	// The single result is final; a later close adds nothing.
	expect(turn.accept(end())).toEqual([]);
});

test("native diagnostics keep the typed decision without forwarding opaque vendor text", () => {
	const key = crypto.randomUUID();
	for (const cause of [
		key,
		{ type: "provider.transport", status: 503, message: key },
		{ type: key, message: key },
		{ _tag: "ProviderRequestError", reason: "authentication", message: key },
		{ _tag: "UnauthorizedError", message: key },
		{ message: key, status: "401", retryAfterMs: "500" },
		new ClientError("Transport", { detail: key }),
	]) {
		const failure = failureFromError(cause);
		expect(JSON.stringify(failure)).not.toContain(key);
		expect(failure).not.toHaveProperty("retryAfterMs");
	}
	const turn = begin();
	turn.accept(inputStart("child", "subagent"));
	const chunks = turn.accept(
		event("session.tool.failed", {
			...owner,
			id: "child",
			executed: false,
			error: { type: "provider.auth", message: key },
			content: [{ type: "text", text: key }],
		}),
	);
	expect(JSON.stringify(chunks)).not.toContain(key);
});

test("only permission.rejected marks a refused tool, once", () => {
	const turn = begin();
	for (const type of ["permission.rejected", "tool.execution", "aborted"]) {
		turn.accept(inputStart(type, "read"));
		const denied = failure(type, type);
		const [call, update] = turn.accept(denied);
		expect(call).toMatchObject({ type: "tool_call", toolCallId: type });
		expect(update).toMatchObject({
			status: type === "aborted" ? "cancelled" : "failed",
		});
		if (type === "permission.rejected")
			expect(update).toHaveProperty("refused", true);
		else expect(update).not.toHaveProperty("refused");
		expect(turn.accept(denied)).toEqual([]);
	}
});

// Waiting for delivery -> running step/compaction -> terminal -> closed.
// Only active work can send progress. Empty, foreign, replayed and late events
// cannot extend the watchdog. Heartbeats never carry or split the reply.
test("throttled activity follows owned live work and stops at completion", () => {
	let now = 0;
	const turn = new ObservedTurn(
		sessionID,
		"submitted",
		undefined,
		undefined,
		() => now,
	);
	const delta = (value: string, id = assistantMessageID): V2Event => ({
		type: "session.reasoning.delta",
		data: { ...owner, assistantMessageID: id, ordinal: 0, delta: value },
		id: String(++seq),
		created: seq,
	});
	const beats = [{ type: "heartbeat" as const }];
	expect(turn.accept(delta("early"))).toEqual([]);
	turn.accept(deliver());
	turn.accept(start());
	expect(turn.accept(delta("foreign", "other"))).toEqual([]);
	expect(turn.accept(delta(""))).toEqual([]);
	expect(turn.accept(delta("a"))).toEqual(beats);
	expect(turn.accept(delta("b"))).toEqual([]);
	now += 10000;
	expect(turn.accept(progress("unseen", { n: 1 }))).toEqual([]);
	turn.accept(inputStart("one", "shell"));
	expect(turn.accept(progress("one", {}))).toEqual([]);
	expect(turn.accept(progress("one", { n: 1 }))).toEqual(beats);
	turn.accept(success("one", "done"));
	now += 10000;
	expect(turn.accept(progress("one", { n: 2 }))).toEqual([]);
	turn.accept(
		event("session.step.ended", {
			...owner,
			cost: 0,
			tokens: usage,
			finish: "stop",
		}),
	);
	expect(turn.accept(delta("late"))).toEqual([]);
	expect(turn.accept(end())[0]).toEqual({
		type: "agent_thought_chunk",
		text: "ab",
	});
	now += 10000;
	expect(turn.accept(delta("late"))).toEqual([]);
});

test("compaction starts and ends belong to this delivered turn and bill exactly once", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	const compact = () =>
		event("session.compaction.started", { sessionID, reason: "auto" });
	const complete = event("session.compaction.ended", {
		sessionID,
		reason: "auto",
		tokens: usage,
		cost: 1,
		text: "internal",
	});
	expect(turn.accept(compact())).toEqual([]);
	turn.accept(deliver());
	expect(turn.accept(complete)).toEqual([]);
	expect(turn.accept(compact())).toEqual([
		{ type: "compaction", phase: "started", trigger: "auto" },
	]);
	const replay = { ...complete, id: "new" };
	expect(turn.accept(replay)).toEqual([
		{ type: "compaction", phase: "completed", trigger: "auto" },
	]);
	expect(turn.accept(replay)).toEqual([]);
	expect(turn.accept(compact())).toHaveLength(1);
	turn.accept(
		event("session.compaction.failed", {
			sessionID,
			reason: "auto",
			cost: 2,
			tokens: usage,
			error: { type: "provider.transport", message: "secret" },
		}),
	);
	const [result] = turn.accept(end());
	expect(result).toMatchObject({
		cost: 3,
		tokens: { input: 34, total: 44, callsPartial: true },
	});
	expect(result).not.toHaveProperty("text");
	expect(result).not.toHaveProperty("tokens.calls");
});

test("malformed counters cannot corrupt partial accounting or overwrite a paid step", () => {
	for (const invalid of [
		{ ...usage, input: "11" },
		{ ...usage, cache: null },
		{ ...usage, reasoning: -1 },
		{ ...usage, output: 1.5 },
	]) {
		const turn = begin();
		turn.accept(
			event("session.step.ended", {
				...owner,
				cost: 1,
				tokens: usage,
				finish: "tool-calls",
			}),
		);
		turn.accept(
			event("session.step.ended", {
				...owner,
				cost: 2,
				tokens: usage,
				finish: "tool-calls",
			}),
		);
		turn.accept(start("other"));
		turn.accept(
			event("session.step.ended", {
				...owner,
				assistantMessageID: "other",
				cost: -1,
				tokens: invalid as typeof usage,
				finish: "stop",
			}),
		);
		const [result] = turn.accept(end());
		expect(result).toMatchObject({
			cost: 1,
			tokens: { input: 17, callsPartial: true },
		});
		expect(result).not.toHaveProperty("tokens.total");
	}
});

test("replayed retries and cumulative snapshots do not invent paid model requests", () => {
	const turn = begin();
	const error = {
		type: "provider.rate-limit",
		message: "vendor diagnostic",
		status: 429,
	};
	// 2.5.1 reuses the OpenCode assistant message ID after a 429 retry.
	turn.accept(
		event("session.retry.scheduled", { ...owner, attempt: 2, at: 1000, error }),
	);
	turn.accept(start());
	turn.accept(
		event("session.step.failed", { ...owner, cost: 1, tokens: usage, error }),
	);
	turn.accept({
		type: "session.usage.updated",
		data: { sessionID, cost: 10, tokens: usage },
		id: String(++seq),
		created: seq,
	});
	turn.accept(start("different"));
	turn.accept(
		event("session.step.ended", {
			...owner,
			assistantMessageID: "different",
			finish: "stop",
			cost: 2,
			tokens: usage,
		}),
	);
	const result = turn.accept(end())[0];
	expect(result).toMatchObject({ cost: 3, tokens: { total: 44 } });
	expect(result).toHaveProperty("tokens.calls.length", 2);
});

test("invalid model identities cannot be reported as another backend", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	turn.accept(deliver());
	const started = start();
	started.data.model = { ...model, providerID: "invalid/slash" };
	turn.accept(started);
	turn.accept(
		event("session.step.ended", {
			...owner,
			finish: "stop",
			cost: 0,
			tokens: usage,
		}),
	);
	const result = turn.accept(end())[0];
	expect(result).not.toHaveProperty("resolvedModel");
	expect(result).not.toHaveProperty("tokens.calls.0.provider");
	expect(result).toHaveProperty("tokens.calls.0.input", 17);
});
