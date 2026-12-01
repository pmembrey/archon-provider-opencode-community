import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { STRUCTURED_TOOL } from "../src/constants";
import { answer, callTool, withFixture } from "./fixture";

// OpenCode compresses a model request body when the provider's settings name an
// encoding (2.3.2 honours `settings.encoding`; 2.4.3 also turns it on by default for
// opencode.ai endpoints) and hands the still-encoded request to the `http.request`
// hook. This fixture forces that path so the hook has to decode the body, rather than
// only the unit suite proving it against a hand-built request.
const seal = crypto.randomUUID();
const token = crypto.randomUUID();
const schema = {
	type: "object",
	properties: {
		value: { type: "string" },
		seal: { type: "string", enum: [seal] },
	},
	required: ["value", "seal"],
	additionalProperties: false,
};

test("a compressed model request still enforces structured output", async () => {
	const seen: Array<{ encoding: string | null; choice: unknown }> = [];
	await withFixture(
		(req, _signal, meta) => {
			seen.push({ encoding: meta.contentEncoding, choice: req.tool_choice });
			const tools = req.tools ?? [];
			const result = tools.find((t) => t.function.name === STRUCTURED_TOOL);
			if (tools.length > 0) {
				expect(result?.function.parameters).toMatchObject(schema);
				expect(result?.function.strict).toBe(true);
				expect(req.tool_choice).toBe("required");
			}
			const step = seen.length;
			if (step === 1) return callTool(req, "read", { path: "value.txt" });
			if (step === 2)
				return callTool(req, STRUCTURED_TOOL, { value: token, seal });
			return answer(req, "done");
		},
		async (f) => {
			await writeFile(join(f.cwd, "value.txt"), token);
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery(
					"Read value.txt and submit the value.",
					f.cwd,
					undefined,
					{
						model: "fixture/org/model",
						outputFormat: { type: "json_schema", schema },
					},
				),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				structuredOutput: { value: token, seal },
				stopReason: "end_turn",
			});
			expect(seen).toHaveLength(3);
			// The plugin decoded every request it rewrites and dropped the header it no
			// longer satisfies, so the backend sees plain JSON and the enforced tool.
			expect(seen.slice(0, 2)).toEqual([
				{ encoding: null, choice: "required" },
				{ encoding: null, choice: "required" },
			]);
			// Once the result is submitted the plugin stops rewriting, so the closing step
			// keeps the driver's compression; a real endpoint accepts it, as this one does.
			expect(seen[2]).toEqual({ encoding: "gzip", choice: undefined });
		},
		{},
		{},
		{ encoding: "gzip" },
	);
}, 30000);
