import { expect, test } from "bun:test";
import { STRUCTURED_TOOL } from "../src/constants";
import { withFixture } from "./fixture";

interface Interaction {
	tools?: { type: string; name: string; parameters: unknown }[];
	generation_config: { tool_choice?: unknown };
}

// Function declarations, tool choice and streaming steps follow
// https://ai.google.dev/api/interactions
async function structuredTurn(useTool: boolean) {
	const schema = {
		type: "object",
		properties: { count: { type: "integer" } },
		required: ["count"],
		additionalProperties: false,
	};
	let requests = 0;
	await withFixture<Interaction>(
		(req) => {
			const submit = ++requests === 1 && useTool;
			if (requests === 1) {
				const result = req.tools?.find((t) => t.name === STRUCTURED_TOOL);
				expect(result).toMatchObject({
					type: "function",
					parameters: schema,
				});
				expect(result).not.toHaveProperty("strict");
				expect(req).not.toHaveProperty("tool_choice");
				expect(req.generation_config.tool_choice).toBe("any");
				expect(req.tools?.some((t) => t.name === "read")).toBe(true);
			} else {
				expect(req.tools ?? []).toEqual([]);
				expect(req.generation_config.tool_choice).not.toBe("any");
			}
			const step = submit
				? {
						type: "function_call",
						id: "call-1",
						name: STRUCTURED_TOOL,
						arguments: { count: 3 },
					}
				: {
						type: "model_output",
						content: [
							{
								type: "text",
								text: useTool ? "done" : 'I finished counting.\n{"count":3}',
							},
						],
					};
			const events = [
				{ event_type: "step.start", index: 0, step },
				{ event_type: "step.stop", index: 0 },
				{
					event_type: "interaction.completed",
					interaction: {
						id: `ix-${requests}`,
						status: submit ? "requires_action" : "completed",
					},
				},
			];
			return new Response(
				events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("Submit the count.", f.cwd, undefined, {
					model: "fixture/org/model",
					outputFormat: { type: "json_schema", schema },
				}),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				structuredOutput: { count: 3 },
			});
			expect(requests).toBe(useTool ? 2 : 1);
		},
		{},
		{},
		{
			package: "@opencode/ai/providers/google/interactions",
			path: "/v1/interactions",
		},
	);
}

test(
	"Gemini Interactions accepts the result tool and completes a structured turn",
	() => structuredTurn(true),
	30000,
);
test(
	"Gemini Interactions recovers a JSON answer when required tool selection is ignored",
	() => structuredTurn(false),
	30000,
);
