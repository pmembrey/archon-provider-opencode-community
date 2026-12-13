import { expect, test } from "bun:test";
import type { SendQueryOptions } from "@archon/provider-contract";
import { answer, withFixture } from "./fixture";

// OpenCode builds catalog variants from model capabilities and operator overrides:
// https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/variant.ts
const nativeModels = {
	"org/model": {
		settings: { reasoningEffort: "medium" },
		capabilities: { reasoning: { supported: true, effort: ["low", "high"] } },
	},
	alternate: {
		capabilities: { reasoning: { supported: true, effort: ["low"] } },
	},
	toggle: {
		capabilities: { reasoning: { supported: false } },
		variants: [
			{ id: "none", body: { thinking: { type: "disabled" } } },
			{ id: "thinking", body: { thinking: { type: "enabled" } } },
		],
	},
	plain: { capabilities: { reasoning: { supported: false } } },
};

test("effort selects the effective model variant for fresh, resumed and concurrent agent turns", async () => {
	const requests: { model: string; effort?: string; thinking?: unknown }[] = [];
	await withFixture(
		(req) => {
			requests.push({
				model: req.model,
				effort: req.reasoning_effort,
				thinking: req.thinking,
			});
			return answer(req, "done");
		},
		async (fixture) => {
			const send = async (options: SendQueryOptions, resume?: string) => {
				const { client, close } = await fixture.connect();
				try {
					const chunks = await Array.fromAsync(
						client.sendQuery("Review this change", fixture.cwd, resume, {
							model: "fixture/org/model",
							...options,
						}),
					);
					return chunks.find((c) => c.type === "result")!;
				} finally {
					await close();
				}
			};
			const defaults = { modelReasoningEffort: "low" };
			const fromConfig = await send({ assistantConfig: defaults });
			expect(fromConfig.isError).not.toBe(true);
			expect(requests.at(-1)?.effort).toBe("low");
			const first = await send({
				assistantConfig: defaults,
				nodeConfig: { effort: "high" },
			});
			expect(first.isError).not.toBe(true);
			expect(first.sessionId).toBeString();
			expect(requests.at(-1)?.effort).toBe("high");
			// Every send starts another plugin process. Reusing the session must change or clear effort.
			for (const [requested, expected] of [
				["medium", "low"],
				[undefined, "medium"],
				["minimal", "low"],
				["persistent", "high"],
			] as const) {
				const result = await send(
					requested ? { nodeConfig: { effort: requested } } : {},
					first.sessionId,
				);
				expect(result).toMatchObject({
					sessionId: first.sessionId,
					resumed: true,
				});
				expect(result.isError).not.toBe(true);
				expect(requests.at(-1)?.effort).toBe(expected);
			}
			const count = requests.length;
			const rejected = await send(
				{ model: "fixture/plain", nodeConfig: { effort: "high" } },
				first.sessionId,
			);
			expect(rejected).toMatchObject({
				isError: true,
				failure: { class: "misconfigured" },
			});
			expect(requests.length).toBe(count);
			expect(
				(await send({ model: "fixture/plain" }, first.sessionId)).isError,
			).not.toBe(true);
			expect(requests.at(-1)).toMatchObject({
				model: "plain",
				effort: undefined,
			});
			expect(
				(
					await send({
						model: "fixture/toggle",
						nodeConfig: { effort: "high" },
					})
				).isError,
			).not.toBe(true);
			expect(requests.at(-1)?.thinking).toEqual({ type: "enabled" });

			const both = await send({
				nodeConfig: {
					nodeId: "compare",
					effort: "high",
					agents: {
						first: { description: "First", prompt: "Review" },
						second: {
							description: "Second",
							prompt: "Review",
							model: "fixture/alternate",
						},
					},
				},
			});
			expect(both.isError).not.toBe(true);
			expect(
				requests
					.slice(-2)
					.map((r) => [r.model, r.effort])
					.sort(),
			).toEqual([
				["alternate", "low"],
				["org/model", "high"],
			]);
		},
		{},
		{
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				providers: { fixture: { models: nativeModels } },
			}),
		},
	);
}, 60000);
