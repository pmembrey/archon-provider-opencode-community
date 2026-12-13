import { expect, test } from "bun:test";
import { STRUCTURED_TOOL } from "../src/constants";
import { answer, callTool, withFixture } from "./fixture";

// Archon schemas constrain strings with `format`. The schema has to survive to the
// endpoint unchanged, and the final submission has to be checked against it.
const schema = {
	type: "object",
	properties: { at: { type: "string", format: "date-time" } },
	required: ["at"],
	additionalProperties: false,
};
const at = "2026-12-01T15:00:00Z";
const uuidSchema = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: { id: { type: "string", format: "uuid" } },
	required: ["id"],
	additionalProperties: false,
};

test("a schema using a string format reaches the endpoint and validates", async () => {
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			const result = (req.tools ?? []).find(
				(t) => t.function.name === STRUCTURED_TOOL,
			);
			if (requests === 1) {
				expect(result?.function.parameters).toMatchObject(schema);
				return callTool(req, STRUCTURED_TOOL, { at });
			}
			return answer(req, "done");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("Submit the timestamp.", f.cwd, undefined, {
					model: "fixture/org/model",
					outputFormat: { type: "json_schema", schema },
				}),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				structuredOutput: { at },
				stopReason: "end_turn",
			});
		},
	);
}, 30000);

test("a workflow gets one result-only correction within the same turn", async () => {
	let step = 0;
	let correct = false;
	await withFixture(
		(req) => {
			step++;
			if (step === 1)
				return callTool(req, STRUCTURED_TOOL, { at: "yesterday" });
			if (step === 2) {
				expect(req.tools?.map((tool) => tool.function.name)).toEqual([
					STRUCTURED_TOOL,
				]);
				expect(JSON.stringify(req.messages)).toContain("yesterday");
				const feedback = JSON.stringify(
					req.messages.filter((m) => m.role === "tool"),
				);
				expect(feedback).toContain("#/properties/at/format");
				expect(feedback).toContain("date-time");
				return callTool(req, STRUCTURED_TOOL, {
					at: correct ? at : "tomorrow",
				});
			}
			expect(req.tools ?? []).toHaveLength(0);
			return answer(req, "done");
		},
		async (f) => {
			const { client } = await f.connect();
			for (correct of [true, false]) {
				step = 0;
				const chunks = await Array.fromAsync(
					client.sendQuery("Submit a timestamp.", f.cwd, undefined, {
						model: "fixture/org/model",
						nodeConfig: { nodeId: "clock" },
						outputFormat: { type: "json_schema", schema },
					}),
				);
				expect(step).toBe(3);
				const firstFailure = chunks.find((c) => c.type === "tool_call_update");
				expect(firstFailure).toMatchObject({
					output: expect.stringContaining("#/properties/at/format"),
				});
				expect(JSON.stringify(firstFailure)).not.toContain("yesterday");
				expect(chunks.filter((c) => c.type === "session")).toHaveLength(1);
				expect(
					chunks
						.filter((c) => c.type === "tool_call_update")
						.map((c) => c.status),
				).toEqual(["failed", correct ? "completed" : "failed"]);
				expect(chunks.at(-2)).toMatchObject({
					tokens: { input: 21, output: 9 },
					...(correct
						? { structuredOutput: { at } }
						: { failure: { class: "schema_unmet" } }),
				});
				if (!correct)
					expect(chunks.at(-2)).not.toHaveProperty("structuredOutput");
			}
		},
	);
}, 30000);

// Probed on 2.4.3 and 2.5.1. Missing arguments fail before the handler.
// A rejected date-time gets a result-only request. A second rejection
// gets a closing request without any tools.
test("a failed submission can be followed by valid fenced JSON even after the tool retry", async () => {
	let attempts = 0;
	let missing = false;
	let step = 0;
	await withFixture(
		(req) => {
			step++;
			if (step <= attempts)
				return callTool(req, STRUCTURED_TOOL, missing ? {} : { at: "invalid" });
			if (missing)
				expect(
					JSON.stringify(req.messages.filter((m) => m.role === "tool")),
				).toContain("tool.execution");
			else if (attempts === 1)
				expect(req.tools?.map((t) => t.function.name)).toEqual([
					STRUCTURED_TOOL,
				]);
			else {
				expect(req.tools ?? []).toHaveLength(0);
				expect(
					JSON.stringify(req.messages.filter((m) => m.role === "system")),
				).toContain("Return only the complete corrected JSON object");
			}
			return answer(req, `\`\`\`json\n${JSON.stringify({ at })}\n\`\`\``);
		},
		async (f) => {
			const { client } = await f.connect();
			for ([attempts, missing] of [
				[2, false],
				[1, true],
				[1, false],
			] as const) {
				step = 0;
				const chunks = await Array.fromAsync(
					client.sendQuery("Submit a timestamp.", f.cwd, undefined, {
						model: "fixture/org/model",
						nodeConfig: { nodeId: "clock" },
						outputFormat: { type: "json_schema", schema },
					}),
				);
				expect(step).toBe(attempts + 1);
				expect(
					chunks
						.filter((c) => c.type === "tool_call_update")
						.map((c) => c.status),
				).toEqual(Array(attempts).fill("failed"));
				const result = chunks.at(-2);
				expect(result).toMatchObject({
					structuredOutput: { at },
					tokens: { input: 7 * (attempts + 1), output: 3 * (attempts + 1) },
				});
				expect(result).not.toHaveProperty("failure");
			}
		},
	);
}, 30000);

// RFC 3339 §5.6 requires the colon in an offset. JSON Schema 2020-12 §7.3.5
// defines `uuid` as a bare UUID.
const invalidFormats = [
	["a date-only value", schema, { at: "2026-12-01" }],
	["an offset without minutes", schema, { at: "2026-12-01T15:00:00+08" }],
	["a compact offset", schema, { at: "2026-12-01T15:00:00+0800" }],
	["an hour of 24", schema, { at: "2026-12-01T24:00:00Z" }],
	["a leap second off UTC", schema, { at: "1990-12-31T23:59:60-08:00" }],
	[
		"a leap second on a day without one",
		schema,
		{ at: "2024-02-15T23:59:60Z" },
	],
	[
		"a UUID URN",
		uuidSchema,
		{ id: "urn:uuid:123e4567-e89b-12d3-a456-426614174000" },
	],
] as const;
for (const [label, outputSchema, input] of invalidFormats) {
	test(`a structured submission rejects ${label}`, async () => {
		await withFixture(
			(req) =>
				req.messages.some((m) => m.role === "tool")
					? answer(req, "done")
					: callTool(req, STRUCTURED_TOOL, input),
			async (f) => {
				const { client } = await f.connect();
				const chunks = await Array.fromAsync(
					client.sendQuery("Submit the value.", f.cwd, undefined, {
						model: "fixture/org/model",
						outputFormat: { type: "json_schema", schema: outputSchema },
					}),
				);
				const result = chunks.at(-2);
				expect(result).toMatchObject({
					type: "result",
					isError: true,
					failure: { class: "schema_unmet" },
				});
				expect(result).not.toHaveProperty("structuredOutput");
			},
		);
	}, 30000);
}

test("an unsupported bound keyword fails the turn before inference", async () => {
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			return answer(req, "unreachable");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("Submit the timestamp.", f.cwd, undefined, {
					model: "fixture/org/model",
					outputFormat: {
						type: "json_schema",
						schema: {
							type: "object",
							properties: {
								at: {
									type: "string",
									format: "date-time",
									formatMinimum: "2026-01-01T00:00:00Z",
								},
							},
							required: ["at"],
						},
					},
				}),
			);
			expect(chunks.at(-1)).toEqual({ type: "settled" });
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				isError: true,
				failure: { class: "misconfigured" },
				errors: [expect.stringContaining("formatMinimum")],
			});
			expect(requests).toBe(0);
		},
	);
}, 30000);
