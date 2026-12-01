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

test("a submission that violates the format fails the turn instead of passing through", async () => {
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			if (requests === 1)
				return callTool(req, STRUCTURED_TOOL, { at: "not-a-date" });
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
				isError: true,
				failure: { class: "schema_unmet" },
				errors: [expect.stringContaining("did not match the requested schema")],
			});
			expect(chunks.at(-2)).not.toHaveProperty("structuredOutput");
		},
	);
}, 30000);
