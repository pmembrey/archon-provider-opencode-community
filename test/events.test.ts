import { expect, test } from "bun:test";
import type { SessionEventDurable, V2Event } from "@opencode/client";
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
const called = (id: string, input: Record<string, unknown>) =>
	event("session.tool.called", { ...owner, id, input, executed: false });
const success = (id: string, output: string) =>
	event("session.tool.success", {
		...owner,
		id,
		executed: false,
		content: [{ type: "text", text: output }],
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
				output: 6,
				total: 44,
				cacheRead: 10,
				cacheWrite: 2,
				cost: 0.75,
			},
			cost: 0.75,
			resolvedModel: { id: model.id },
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

test("only a completed, validated result tool from this inbox supplies structured output", () => {
	const schema = {
		type: "object",
		properties: { answer: { type: "integer" } },
		required: ["answer"],
		additionalProperties: false,
	};
	for (const [input, status, valid] of [
		[{ answer: 42 }, "completed", true],
		[{ answer: "bad" }, "completed", false],
		[{ answer: 42 }, "failed", false],
	] as const) {
		const turn = begin(schema);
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
		const [result] = turn.accept(end());
		expect(result).toMatchObject(
			valid
				? { type: "result", structuredOutput: { answer: 42 } }
				: { type: "result", isError: true, failure: { class: "schema_unmet" } },
		);
	}
	const unanswered = begin(schema);
	unanswered.accept(text('{"answer":42}'));
	expect(unanswered.accept(end())[0]).toMatchObject({
		type: "result",
		failure: { class: "schema_unmet" },
	});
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
		tokens: { input: 17, output: 3, cacheRead: 5, cacheWrite: 1, cost: 1 },
		failure: { class: "rate_limited", evidence: "Wait", retryAfterMs: 500 },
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

test("native pending permission fails its owner and closes in-flight calls", () => {
	const turn = begin();
	const request = {
		type: "permission.asked",
		id: "evt",
		created: 1,
		data: { sessionID, id: "perm", action: "read", resources: ["x"] },
	} satisfies V2Event;
	expect(
		turn.accept({ ...request, data: { ...request.data, sessionID: "other" } }),
	).toEqual([]);
	const [result] = turn.accept(request);
	expect(result).toMatchObject({
		type: "result",
		failure: {
			class: "misconfigured",
			evidence: expect.stringContaining("read"),
		},
	});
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
	expect(chunks).toEqual([{ type: "agent_message_chunk", text: "complete" }]);
	chunks.push(
		...turn.close({ class: "transient", evidence: "connection closed" }),
	);
	expect(chunks.slice(1, 3)).toEqual([
		{ type: "agent_thought_chunk", text: "reasoning" },
		{ type: "agent_message_chunk", text: "part" },
	]);
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		text: "completepart",
		isError: true,
	});
});

test("a setup failure before inbox delivery is attributed only after enqueue and execution start", () => {
	const turn = new ObservedTurn(sessionID, "submitted");
	const fail = () =>
		event("session.execution.failed", {
			sessionID,
			error: { type: "provider.no-route", message: "Route unavailable" },
		});
	expect(turn.accept(fail())).toEqual([]);
	turn.accept(
		event("session.inbox.enqueued", {
			sessionID,
			inboxID: "submitted",
			item: { type: "user", payload: { text: "fixture" }, delivery: "queue" },
		}),
	);
	expect(turn.accept(fail())).toEqual([]);
	turn.accept(event("session.execution.started", { sessionID }));
	expect(turn.accept(fail())[0]).toMatchObject({
		type: "result",
		failure: { class: "misconfigured" },
	});
});

test("a second inbox delivery ends attribution without accepting its future assistant steps", () => {
	const turn = begin();
	expect(turn.accept(deliver("unrelated"))[0]).toMatchObject({
		type: "result",
		isError: true,
	});
	expect(turn.accept(start("someone-else"))).toEqual([]);
	expect(turn.accept(text("unrelated answer", "someone-else"))).toEqual([]);
});

test("native RPC error tags distinguish missing models, rejected credentials and vendor throttling without HTTP status", () => {
	expect(
		failureFromError({
			_tag: "ModelNotFoundError",
			providerID: "custom",
			modelID: "missing",
			message: "Not found",
		}),
	).toEqual({ class: "misconfigured", evidence: "Not found" });
	expect(
		failureFromError({
			_tag: "ProviderRequestError",
			providerID: "custom",
			reason: "authentication",
			message: "Invalid account",
		}),
	).toEqual({ class: "auth", evidence: "Invalid account" });
	expect(
		failureFromError({
			_tag: "ProviderRequestError",
			providerID: "custom",
			reason: "overloaded",
			message: "Try later",
			retryAfterMs: 1000,
		}),
	).toEqual({ class: "overloaded", evidence: "Try later", retryAfterMs: 1000 });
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
		["2026-12-01T23:59:60Z", true],
		// Calendar validity stays part of the format: 2026 is not a leap year.
		["2026-02-29T15:00:00Z", false],
		// RFC 3339 §5.6 requires the colon; a bare hour or compact offset is not a time.
		["2026-12-01T15:00:00+08", false],
		["2026-12-01T15:00:00+0800", false],
		["2026-12-01T15:00:00+24:00", false],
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
