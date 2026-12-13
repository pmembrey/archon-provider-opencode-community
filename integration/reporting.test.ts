import { expect, test } from "bun:test";
import { answer, callTool, withFixture } from "./fixture";

const model = "fixture/org/model";

test("a reflected credential never reaches the Archon result or diagnostics", async () => {
	const secret = crypto.randomUUID();
	let attempts = 0;
	await withFixture(
		() => {
			attempts++;
			return Response.json(
				{ error: { type: "fixture", message: `Incorrect key: ${secret}` } },
				{ status: 401 },
			);
		},
		async (fixture) => {
			const logs: unknown[] = [];
			const { client } = await fixture.connect((record) => logs.push(record));
			const chunks = await Array.fromAsync(
				client.sendQuery("Test authentication", fixture.cwd, undefined, {
					model,
				}),
			);
			expect(attempts).toBe(1);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				isError: true,
				failure: { class: "auth" },
			});
			expect(logs).toContainEqual(
				expect.objectContaining({ bindings: { failureClass: "auth" } }),
			);
			expect(JSON.stringify({ chunks, logs })).not.toContain(secret);
		},
		{},
		{ FIXTURE_MODEL_KEY: secret },
	);
}, 30000);

// On 2.4.3 and 2.5.1 a tool step near the context limit triggers a separate
// summarization request. An invalid summary gets a second attempt, billed
// together in one session.compaction.failed. session.usage.updated is cumulative.
for (const valid of [true, false]) {
	test(`a native refusal and ${valid ? "completed" : "failed"} compaction retain each charge once`, async () => {
		let requests = 0;
		await withFixture(
			async (req) => {
				requests++;
				if (requests === 1) {
					const tool = callTool(req, "read", { path: "README.md" });
					const body = (await tool.text())
						.replace('"prompt_tokens":7', '"prompt_tokens":23900')
						.replace('"total_tokens":10', '"total_tokens":23903');
					return new Response(body, { headers: tool.headers });
				}
				if (requests === 2 && valid)
					return answer(
						req,
						"## Objective\n- review README.md\n\n## Work State\n### Completed\n- tried reading\n\n## Next Move\n- finish",
					);
				return answer(req, "done");
			},
			async (fixture) => {
				const { client } = await fixture.connect();
				const { models } = await client.listModels({
					signal: AbortSignal.timeout(10000),
				});
				const chunks = await Array.fromAsync(
					client.sendQuery("Read README.md", fixture.cwd, undefined, { model }),
				);
				expect(requests).toBe(3);
				expect(chunks.find((c) => c.type === "tool_call_update")).toMatchObject(
					{
						status: "failed",
						refused: true,
					},
				);
				expect(
					chunks.filter((c) => c.type === "compaction").map((c) => c.phase),
				).toEqual(valid ? ["started", "completed"] : ["started"]);
				expect(chunks.some((c) => c.type === "heartbeat")).toBe(true);
				const result = chunks.find((c) => c.type === "result");
				expect(result).toMatchObject({
					resolvedModel: { id: model },
					tokens: { input: 23914, output: 9, total: 23923, callsPartial: true },
				});
				expect(result?.tokens?.calls).toHaveLength(valid ? 2 : 1);
				expect(result?.tokens?.calls?.[0]).toMatchObject({
					input: 23900,
					output: 3,
					provider: "fixture",
					model: "org/model",
				});
				expect(result?.cost).toBeCloseTo(0.023932, 9);
				if (valid) expect(result?.text).toBe("done");
				else expect(result?.isError).toBe(true);
				expect(models.find((m) => m.id === model)?.details).toEqual({
					provider: "fixture",
					modelId: "org/model",
					reasoning: true,
					cost: { input: 1, output: 2 },
					contextWindow: 24000,
				});
			},
			{
				permissions: [
					{ action: "read", resource: "README.md", effect: "deny" },
				],
			},
			{
				OPENCODE_CONFIG_CONTENT: JSON.stringify({
					providers: {
						fixture: {
							models: {
								"org/model": {
									capabilities: {
										reasoning: { supported: true, effort: ["low", "high"] },
									},
									limit: { context: 24000, output: 2000 },
									cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
								},
							},
						},
					},
				}),
			},
		);
	}, 30000);
}
