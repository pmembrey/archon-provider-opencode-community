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

test("submissions that violate a string format fail the turn instead of passing through", async () => {
	// Values a model plausibly produces that the strict formats forbid: RFC 3339 §5.6
	// requires the colon in an offset, and JSON Schema 2020-12 §7.3.5 defines `uuid` as
	// a bare UUID rather than a URN.
	const cases = [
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
	for (const [label, outputSchema, input] of cases) {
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
				expect({ label, result }).toMatchObject({
					result: {
						type: "result",
						isError: true,
						failure: { class: "schema_unmet" },
					},
				});
				expect(result).not.toHaveProperty("structuredOutput");
			},
		);
	}
}, 30000);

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
