import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { answer, callTool, withFixture } from "./fixture";

test("rejects native tool collisions before a request reaches the model", async () => {
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			return answer(req, "unexpected");
		},
		async (f) => {
			const { client } = await f.connect();
			for (const name of ["read", "archon_submit_result"]) {
				const chunks = await Array.fromAsync(
					client.sendQuery("no", f.cwd, undefined, {
						model,
						nativeTools: [
							{
								name,
								description: "duplicate",
								inputSchema: { properties: {}, required: [] },
								handler: async () => "unexpected",
							},
						],
					}),
				);
				expect(chunks.at(-2)).toMatchObject({ isError: true });
			}
			expect(requests).toBe(0);
		},
	);
}, 20000);

test("a host tool reports its intentional error to the model and the turn continues", async () => {
	let step = 0;
	const jsonSchema = {
		type: "object",
		properties: { values: { type: "array", items: { type: "number" } } },
		required: ["values"],
		additionalProperties: false,
	};
	await withFixture(
		(req) => {
			if (++step === 1) {
				expect(
					req.tools?.find((t) => t.function.name === "check_values")?.function
						.parameters,
				).toMatchObject(jsonSchema);
				return callTool(req, "check_values", { values: [5, 7] });
			}
			expect(
				JSON.stringify(req.messages.filter((m) => m.role === "tool")),
			).toContain("values must be even");
			return answer(req, "recovered");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("check", f.cwd, undefined, {
					model,
					nativeTools: [
						{
							name: "check_values",
							description: "Validate values",
							inputSchema: { jsonSchema },
							handler: async (input) => {
								expect(input).toEqual({ values: [5, 7] });
								throw Error("values must be even");
							},
						},
					],
				}),
			);
			expect(chunks.find((c) => c.type === "tool_call_update")).toMatchObject({
				status: "failed",
			});
			expect(chunks.at(-2)).toMatchObject({ text: "recovered" });
			expect(step).toBe(2);
		},
	);
}, 15000);

const model = "fixture/org/model";
test("node scope allows only selected tools and skills even with Code Mode", async () => {
	const seen: string[][] = [];
	const system: string[] = [];
	await withFixture(
		(req) => {
			seen.push(req.tools?.map((t) => t.function.name) ?? []);
			system.push(JSON.stringify(req.messages));
			return answer(req, "ok");
		},
		async (f) => {
			const dir = `${f.cwd}/.opencode/skills/sample`;
			await mkdir(dir, { recursive: true });
			await Bun.write(
				`${dir}/SKILL.md`,
				"---\nname: sample\ndescription: sample-skill-marker\n---\nRead documentation.",
			);
			const { client } = await f.connect();
			for (const nodeConfig of [
				{
					allowed_tools: ["Read", "bash", "write", "skill"],
					denied_tools: ["bash"],
					skills: ["sample"],
				},
				{ allowed_tools: [] },
				{ denied_tools: ["read", "bash"] },
			]) {
				const chunks = await Array.fromAsync(
					client.sendQuery("hi", f.cwd, undefined, { model, nodeConfig }),
				);
				expect(chunks.at(-2)).toMatchObject({ text: "ok" });
			}
			expect(seen[0].sort()).toEqual(["read", "skill"]);
			expect(system[0]).toContain("sample-skill-marker");
			expect(system[1]).not.toContain("sample-skill-marker");
			expect(seen[1]).toEqual([]);
			expect(seen[2]).not.toContain("read");
			expect(seen[2]).not.toContain("shell");
		},
		{
			experimental: { full_codemode: true },
			permissions: [{ action: "edit", resource: "*", effect: "deny" }],
		},
	);
}, 30000);

test("Archon tools invoke only the current turn's handler over the provider connection and carry the tool id", async () => {
	const calls: unknown[] = [];
	let requests = 0;
	await withFixture(
		(req) => {
			requests++;
			const tool = req.tools?.find((t) => t.function.name === "check_build");
			if (requests === 1) {
				expect(tool?.function.parameters).toMatchObject({
					properties: { ready: { type: "boolean" } },
					required: ["ready"],
				});
				return callTool(req, "check_build", { ready: true }, "call-check");
			}
			if (requests === 2)
				expect(JSON.stringify(req.messages)).toContain("handler-marker");
			else expect(tool).toBeUndefined();
			return answer(req, "done");
		},
		async (f) => {
			const { client } = await f.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("check", f.cwd, undefined, {
					model,
					nativeTools: [
						{
							name: "check_build",
							description: "Check build",
							inputSchema: {
								properties: { ready: { kind: "boolean" } },
								required: ["ready"],
							},
							handler: async (input, call) => {
								calls.push({ input, call });
								return "handler-marker";
							},
						},
					],
				}),
			);
			expect(chunks.at(-2)).toMatchObject({ text: "done" });
			expect(calls).toEqual([
				{ input: { ready: true }, call: { providerCallId: "call-check" } },
			]);
			expect(chunks.find((c) => c.type === "tool_call_update")).toMatchObject({
				status: "completed",
				output: "handler-marker",
			});
			await Array.fromAsync(
				client.sendQuery("next", f.cwd, undefined, { model }),
			);
			expect(requests).toBe(3);
		},
	);
}, 20000);
