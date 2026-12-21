import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { answer, callTool, withFixture } from "./fixture";

const exec = promisify(execFile);
const archon = process.env.ARCHON_HOST_ROOT;
test.skipIf(!archon)(
	"local upgrade checks protocol 6 ownership before replacing an existing executable",
	async () => {
		await withFixture(
			(req) => answer(req, "unexpected"),
			async (f) => {
				const home = join(f.env.HOME!, "archon");
				const plugins = join(home, "plugins");
				const file = join(
					plugins,
					"installed",
					"pmembrey",
					"archon-provider-opencode-community",
					"receipt.json",
				);
				const install = () =>
					exec(
						process.execPath,
						[
							join(import.meta.dirname, "../scripts/install-local.mjs"),
							resolve(archon!),
						],
						{ cwd: f.cwd, env: { ...f.env, ARCHON_HOME: home } },
					);
				await install();
				const current = await Bun.file(file).json();
				expect(current.descriptor.protocol).toBe(8);
				// Shape recorded from v0.5.2 installed by the Archon 0.19.0 CLI.
				// https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/plugin-manifest/src/store.ts
				const binary = join(plugins, current.files[0].path);
				const previousBytes = "previous executable";
				await writeFile(binary, previousBytes);
				const old = {
					...current,
					files: [
						{
							path: current.files[0].path,
							sha256: new Bun.CryptoHasher("sha256")
								.update(previousBytes)
								.digest("hex"),
						},
					],
					manifest: {
						...current.manifest,
						compatibility: { archon: ">=0.19.0 <0.20.0" },
					},
					descriptor: { ...current.descriptor, version: "0.5.2", protocol: 6 },
				};
				for (const invalid of [
					{ ...old, descriptor: { ...old.descriptor, protocol: 9 } },
					{ ...old, descriptor: { ...old.descriptor, id: "other" } },
					{ ...old, manifest: { ...old.manifest, name: "other" } },
					{ ...old, manifest: { ...old.manifest, companions: ["extra.wasm"] } },
					{ ...old, files: [{ ...old.files[0], sha256: "0".repeat(64) }] },
					{ ...old, files: [...old.files, ...old.files] },
				]) {
					await writeFile(file, JSON.stringify(invalid));
					await expect(install()).rejects.toThrow();
					expect(await Bun.file(file).json()).toEqual(invalid);
					expect(await Bun.file(binary).text()).toBe(previousBytes);
				}
				await writeFile(file, JSON.stringify(old));
				await install();
				expect(
					new Bun.CryptoHasher("sha256")
						.update(await Bun.file(binary).arrayBuffer())
						.digest("hex"),
				).toBe(current.files[0].sha256);
				expect((await Bun.file(file).json()).descriptor).toEqual(
					current.descriptor,
				);
				await install();
				expect((await Bun.file(file).json()).files).toEqual(current.files);

				// Archon's diagnostic also permits moving the old binary aside.
				await writeFile(file, JSON.stringify(old));
				await writeFile(binary, previousBytes);
				const backup = join(home, "backup");
				await rename(binary, backup);
				await symlink(backup, binary);
				await expect(install()).rejects.toThrow();
				await unlink(binary);
				await install();
				expect((await Bun.file(file).json()).files).toEqual(current.files);
				expect(await Bun.file(backup).text()).toBe(previousBytes);
			},
		);
	},
	30000,
);

test.skipIf(!archon)(
	"a locally installed provider runs a workflow through Archon's CLI",
	async () => {
		const token = crypto.randomUUID();
		let requests = 0;
		await withFixture(
			(req) => {
				requests++;
				expect(req.reasoning_effort).toBe("high");
				if (
					req.tools?.some((t) => t.function.name === "archon_submit_result")
				) {
					expect(
						JSON.stringify(req.messages.filter((m) => m.role === "assistant")),
					).toContain(token);
					return callTool(req, "archon_submit_result", { answer: token });
				}
				if (requests > 2) return answer(req, "submitted");
				if (requests === 1)
					return callTool(req, "read", { path: "fixture.txt" });
				expect(
					JSON.stringify(req.messages.filter((m) => m.role === "tool")),
				).toContain(token);
				return answer(req, token);
			},
			async (f) => {
				const project = f.cwd;
				const root = resolve(archon!);
				const env = {
					...f.env,
					ARCHON_HOME: join(f.env.HOME!, "archon"),
					DATABASE_URL: "",
					ARCHON_LOG_LEVEL: "error",
					ARCHON_TELEMETRY_DISABLED: "1",
					ARCHON_USER_ID: "fixture",
				};
				const command = { cwd: project, env, timeout: 45000 };
				const git = (...args: string[]) => exec("git", args, command);
				const folder = join(project, ".archon", "workflows", "provider-smoke");
				await mkdir(folder, { recursive: true });
				await writeFile(join(project, "fixture.txt"), token);
				await writeFile(
					join(folder, "provider-smoke.yaml"),
					[
						"name: provider-smoke",
						"description: Verify the freshly installed OpenCode adapter before using it for workflows.",
						"provider: opencode-community",
						"model: fixture/org/model",
						"effort: high",
						"nodes:",
						"  - id: read",
						"    prompt: |",
						"      Verify the newly built provider can pass file-backed answers to Archon.",
						"      This checks the install path before the plugin is used for real work.",
						"      Read only fixture.txt. Return exactly its value. Archon must record that value as the node output.",
						"  - id: compare",
						"    depends_on: [read]",
						"    prompt: Review the previous answer and independently return a result.",
						"    agents:",
						"      first: { description: First reviewer, prompt: Return an answer }",
						"      second: { description: Second reviewer, prompt: Return an answer }",
						"    output_format:",
						"      type: object",
						"      properties:",
						...["first", "second"].map(
							(key) =>
								"        " +
								key +
								": { type: object, properties: { answer: { type: string } }, required: [answer], additionalProperties: false }",
						),
						"      required: [first, second]",
						"      additionalProperties: false",
						"",
					].join("\n"),
				);
				await git("init", "-q", "-b", "main");
				await git("add", ".archon", "fixture.txt");
				await git(
					"-c",
					"user.email=fixture@example.invalid",
					"-c",
					"user.name=Fixture",
					"commit",
					"-qm",
					"fixture",
				);
				const remote = join(f.env.HOME!, "origin.git");
				await git("init", "--bare", "-q", "-b", "main", remote);
				await git("remote", "add", "origin", remote);
				await git("push", "-q", "origin", "HEAD");

				await exec(
					process.execPath,
					[join(import.meta.dirname, "../scripts/install-local.mjs"), root],
					command,
				);
				// Archon 0.20 starts runs from a registered project's workflow source.
				// https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/docs-web/src/content/docs/reference/cli.md
				const cli = join(root, "packages/cli/src/cli.ts");
				await exec(
					process.execPath,
					[cli, "project", "add", "--path", project, "--name", "fixture"],
					command,
				);
				// The CLI seals its captured workflow source read-only even when a run fails.
				const { restoreWrite } = await import(
					pathToFileURL(join(root, "packages/paths/src/writable-tree.ts")).href
				);
				try {
					await exec(
						process.execPath,
						[
							cli,
							"workflow",
							"run",
							"--workflow",
							"provider-smoke",
							"--project",
							"fixture",
							"--no-worktree",
						],
						command,
					);
				} finally {
					await restoreWrite(join(env.ARCHON_HOME, "workspaces"));
				}
				const db = new Database(join(env.ARCHON_HOME, "archon.db"), {
					readonly: true,
				});
				try {
					const row = db
						.query<{ output: string }, []>(
							"SELECT json_extract(data,'$.node_output') AS output FROM remote_agent_workflow_events WHERE event_type='node_completed' AND step_name='read'",
						)
						.get();
					expect(row?.output).toContain(token);
					const group = db
						.query<{ output: string }, []>(
							"SELECT json_extract(data,'$.node_output') AS output FROM remote_agent_workflow_events WHERE event_type='node_completed' AND step_name='compare'",
						)
						.get();
					expect(JSON.parse(group!.output)).toEqual({
						first: { answer: token },
						second: { answer: token },
					});
					expect(requests).toBe(6);
				} finally {
					db.close();
				}
			},
		);
	},
	90000,
);
