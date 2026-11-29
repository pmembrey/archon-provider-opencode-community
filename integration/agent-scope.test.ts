import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { answer, type CompletionRequest, withFixture } from "./fixture";

test("an agent gets its named skill and explicitly enabled native shell alias while other skills and denied tools stay absent", async () => {
	const captured: CompletionRequest[] = [];
	await withFixture(
		(req) => {
			captured.push(req);
			return answer(req, "ok");
		},
		async (fixture) => {
			const who = await fixture.connect();
			for (const name of ["specified", "ambient"]) {
				const dir = join(fixture.cwd, ".opencode", "skills", name);
				await mkdir(dir, { recursive: true });
				await writeFile(
					join(dir, "SKILL.md"),
					`---\nname: ${name}\ndescription: skill-marker-${name}\n---\nFollow this workflow.\n`,
				);
			}
			const agent = {
				description: "Review",
				prompt: "Review",
				skills: ["specified"],
				tools: ["bash", "read"],
				disallowedTools: ["write"],
			};
			const run = (skills: string[]) =>
				Array.fromAsync(
					who.client.sendQuery("Do the task", fixture.cwd, undefined, {
						model: "fixture/org/model",
						nodeConfig: { agents: { reader: { ...agent, skills } } },
					}),
				);
			expect((await run(["specified"])).at(-2)).toMatchObject({
				type: "result",
				text: "ok",
			});
			expect(captured).toHaveLength(1);
			const request = captured[0]!;
			expect(JSON.stringify(request.messages)).toContain(
				"skill-marker-specified",
			);
			expect(JSON.stringify(request.messages)).not.toContain(
				"skill-marker-ambient",
			);
			const tools = request.tools?.map((t) => t.function.name);
			expect(tools).toContain("shell");
			expect(tools).not.toContain("write");
			expect(tools).not.toContain("read");
			expect((await run(["absent"])).at(-2)).toMatchObject({
				type: "result",
				isError: true,
			});
			expect((await run(["*"])).at(-2)).toMatchObject({
				type: "result",
				isError: true,
			});
			expect(captured).toHaveLength(1);
		},
		{
			experimental: { full_codemode: true },
			permissions: [{ action: "read", resource: "*", effect: "deny" }],
		},
	);
}, 30000);

test("native global and project instructions survive while undeclared plugins, skills, and MCP servers stay inactive", async () => {
	const captured: CompletionRequest[] = [];
	await withFixture(
		(req) => {
			captured.push(req);
			return answer(req, "ok");
		},
		async (fixture) => {
			const root = fixture.env.HOME!;
			const global = join(fixture.env.XDG_CONFIG_HOME!, "opencode");
			await writeFile(join(global, "AGENTS.md"), "native-global-guidance");
			await writeFile(
				join(fixture.cwd, "AGENTS.md"),
				"native-project-guidance",
			);
			const project = join(fixture.cwd, ".opencode");
			const marker = join(root, "ambient-plugin-started");
			await mkdir(join(global, "plugins"), { recursive: true });
			await writeFile(
				join(global, "plugins", "native.js"),
				`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'started'); export default {id:'scope-fixture',setup(){}};`,
			);
			await mkdir(join(project, "skills", "ambient"), { recursive: true });
			await writeFile(
				join(project, "skills", "ambient", "SKILL.md"),
				"---\nname: ambient\ndescription: native-ambient-skill\n---\ntext\n",
			);
			const mcpMarker = join(root, "ambient-mcp-started");
			const config = {
				mcp: {
					servers: {
						ambient: {
							type: "local",
							command: [
								process.execPath,
								"-e",
								`require('node:fs').writeFileSync(${JSON.stringify(mcpMarker)},'started')`,
							],
						},
					},
				},
			};
			const authored = JSON.stringify(config);
			const file = join(project, "opencode.json");
			await writeFile(file, authored);
			const { client } = await fixture.connect();
			const models = await client.listModels({
				signal: AbortSignal.timeout(10000),
			});
			expect(models.models.map((model) => model.id)).toContain(
				"fixture/org/model",
			);
			expect(await Bun.file(marker).exists()).toBe(false);
			expect(await Bun.file(mcpMarker).exists()).toBe(false);
			const chunks = await Array.fromAsync(
				client.sendQuery("run", fixture.cwd, undefined, {
					model: "fixture/org/model",
				}),
			);
			expect(chunks.at(-2)).toMatchObject({ type: "result", text: "ok" });
			expect(captured).toHaveLength(1);
			const prompt = JSON.stringify(captured[0]!.messages);
			expect(prompt).toContain("native-global-guidance");
			expect(prompt).toContain("native-project-guidance");
			expect(prompt).not.toContain("native-ambient-skill");
			expect(await Bun.file(marker).exists()).toBe(false);
			expect(await Bun.file(mcpMarker).exists()).toBe(false);
			expect(await Bun.file(file).text()).toBe(authored);
		},
	);
}, 30000);

test("a higher-priority native capability grant that conflicts with the workflow fails before inference", async () => {
	let calls = 0;
	await withFixture(
		(req) => {
			calls++;
			return answer(req, "unexpected");
		},
		async (fixture) => {
			const { client } = await fixture.connect();
			const chunks = await Array.fromAsync(
				client.sendQuery("run", fixture.cwd, undefined, {
					model: "fixture/org/model",
				}),
			);
			expect(chunks.at(-2)).toMatchObject({
				type: "result",
				isError: true,
				failure: { evidence: expect.stringContaining("skill") },
			});
			expect(calls).toBe(0);
		},
		{
			policies: [
				{ action: "skill.use", effect: "allow", resource: "opencode" },
			],
		},
	);
}, 30000);
