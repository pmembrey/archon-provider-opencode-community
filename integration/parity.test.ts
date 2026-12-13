import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { MessageChunk, SendQueryOptions } from "@archon/provider-contract";
import { connectProvider } from "@archon/provider-contract/plugin";
import { providerAssetName } from "../scripts/release";
import { type BaselineQuery, PARITY_TURN_TIMEOUT_MS } from "./baseline-fixture";
import {
	childTimeout,
	terminate,
	waitForExit,
	waitForExitAndDrain,
} from "./bounded-child";
import { answer, type CompletionRequest, callTool } from "./fixture";

const baseline = process.env.ARCHON_BASELINE_ROOT;
const v1 = process.env.OPENCODE_V1_BIN;
const v2 = process.env.OPENCODE_V2_BIN;
const nativeModel = "owner/model";
const system = "Use the isolated parity fixture.";
const schema = {
	type: "object",
	properties: { answer: { type: "string" } },
	required: ["answer"],
	additionalProperties: false,
};
const readPrompt = "Read fixture.txt and report the receipt.";
const resumePrompt = "Recall the receipt from the previous answer.";
const schemaPrompt = "Submit the receipt as a structured answer.";
// The child's turn deadline does not cover startup or shutdown.
const PARITY_CHILD_TIMEOUT_MS = PARITY_TURN_TIMEOUT_MS + 10_000;

async function fixtureEnv(
	root: string,
	bin: string,
	version: 1 | 2,
	baseURL: string,
) {
	const binDir = join(root, "bin");
	const cfg = join(root, "config/opencode");
	const cwd = join(root, "checkout");
	await Promise.all([
		mkdir(binDir, { recursive: true }),
		mkdir(cfg, { recursive: true }),
		mkdir(cwd, { recursive: true }),
	]);
	await symlink(bin, join(binDir, "opencode"));
	// On POSIX the V1 SDK stops its own child. Archon's optional lsof/fuser
	// fallback can select the connected client and SIGKILL the baseline itself.
	// Give the parity turns their CLI and file tools without host process lookup.
	const isolateV1 = version === 1 && process.platform !== "win32";
	if (isolateV1) {
		for (const name of ["git", "rg", "sh"]) {
			const path = Bun.which(name);
			if (path) await symlink(path, join(binDir, name));
		}
	}
	const cost = { input: 1, output: 2 };
	const model = { [nativeModel]: { name: "Parity model", cost } };
	const config =
		version === 1
			? {
					model: `fixture/${nativeModel}`,
					autoupdate: false,
					share: "disabled",
					snapshot: false,
					enabled_providers: ["fixture"],
					provider: {
						fixture: {
							npm: "@ai-sdk/openai-compatible",
							name: "Loopback",
							options: { baseURL, apiKey: "local-only" },
							models: model,
						},
					},
				}
			: {
					model: `fixture/${nativeModel}`,
					update: "disable",
					snapshots: false,
					share: "disabled",
					experimental: { full_codemode: false },
					providers: {
						fixture: {
							package: "@opencode/ai/providers/openai-compatible",
							name: "Loopback",
							env: ["FIXTURE_KEY"],
							settings: { baseURL },
							models: model,
						},
					},
					policies: [
						{ action: "provider.use", resource: "*", effect: "deny" },
						{ action: "provider.use", resource: "fixture", effect: "allow" },
					],
				};
	await writeFile(join(cfg, "opencode.json"), JSON.stringify(config));
	const env: Record<string, string> = {
		HOME: root,
		PATH: isolateV1 ? binDir : [binDir, process.env.PATH].join(delimiter),
		TMPDIR: tmpdir(),
		LANG: "en_US.UTF-8",
		XDG_CONFIG_HOME: join(root, "config"),
		XDG_DATA_HOME: join(root, "data"),
		XDG_CACHE_HOME: join(root, "cache"),
		XDG_STATE_HOME: join(root, "state"),
		ARCHON_HOME: join(root, "archon"),
		FIXTURE_KEY: "local-only",
		OPENCODE_DISABLE_CLAUDE_CODE: "1",
		OPENCODE_DISABLE_MODELS_FETCH: "1",
		HTTP_PROXY: "http://127.0.0.1:1",
		HTTPS_PROXY: "http://127.0.0.1:1",
		NO_PROXY: "127.0.0.1,localhost",
	};
	return { env, cwd };
}

async function runQuery(
	version: 1 | 2,
	env: Record<string, string>,
	query: BaselineQuery,
): Promise<MessageChunk[]> {
	if (version === 1) {
		const result = join(env.HOME, `result-${crypto.randomUUID()}.json`);
		const child = Bun.spawn(
			[process.execPath, join(import.meta.dirname, "baseline-fixture.ts")],
			{
				cwd: query.cwd,
				env: {
					...env,
					ARCHON_BASELINE_ROOT: resolve(baseline!),
					PARITY_RESULT: result,
				},
				stdin: new Blob([JSON.stringify(query)]),
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		try {
			const stderr = await waitForExitAndDrain(
				child,
				child.stderr,
				"V1 provider",
				PARITY_CHILD_TIMEOUT_MS,
			);
			if (child.exitCode !== 0)
				throw new Error(
					`Bundled V1 fixture exited ${child.exitCode ?? child.signalCode}: ${stderr}`,
				);
			return JSON.parse(await readFile(result, "utf8"));
		} catch (cause) {
			await terminate(child);
			throw cause;
		}
	}
	const binary =
		process.env.OPENCODE_PLUGIN_BIN ??
		join(import.meta.dirname, "..", "dist", providerAssetName());
	const child = Bun.spawn([resolve(binary)], {
		env,
		cwd: query.cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	let wire: Awaited<ReturnType<typeof connectProvider>> | undefined;
	let failure: unknown;
	let chunks: MessageChunk[] | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		chunks = await Promise.race([
			(async () => {
				wire = await connectProvider({
					readable: child.stdout,
					writable: new WritableStream({
						write(chunk) {
							child.stdin.write(chunk);
							return Promise.resolve(child.stdin.flush()).then(() => {});
						},
						close() {
							child.stdin.end();
						},
					}),
				});
				return Array.fromAsync(
					wire.sendQuery(query.prompt, query.cwd, query.resume, {
						...query.options,
						abortSignal: AbortSignal.timeout(PARITY_TURN_TIMEOUT_MS),
					}),
				);
			})(),
			new Promise<never>((_, reject) => {
				deadline = setTimeout(
					() => reject(childTimeout("V2 provider", PARITY_CHILD_TIMEOUT_MS)),
					PARITY_CHILD_TIMEOUT_MS,
				);
			}),
		]);
		child.stdin.end();
		await waitForExit(child, "V2 provider", PARITY_CHILD_TIMEOUT_MS);
		expect(child.exitCode).toBe(0);
	} catch (cause) {
		failure = cause;
		child.stdin.end();
		await terminate(child);
	} finally {
		if (deadline) clearTimeout(deadline);
	}
	// Close the wire after the child is gone; a close error only matters when
	// the turn itself succeeded.
	let closeFailure: unknown;
	try {
		await wire?.close();
	} catch (cause) {
		closeFailure = cause;
	}
	if (failure !== undefined) throw failure;
	if (closeFailure !== undefined) throw closeFailure;
	if (chunks === undefined)
		throw new Error("V2 parity turn produced no result");
	return chunks;
}

const resultOf = (chunks: MessageChunk[]) => {
	expect(chunks.at(-1)?.type).toBe("settled");
	const result = chunks.findLast((c) => c.type === "result");
	if (!result || result.isError)
		throw new Error(`Turn failed: ${JSON.stringify(result)}`);
	return result;
};

// Build with `bun run build`, then run:
// ARCHON_BASELINE_ROOT=<Archon-0.17.1-checkout> OPENCODE_V1_BIN=<1.19.6-opencode> OPENCODE_V2_BIN=<2.4.3-or-2.5.1-opencode> bun test integration/parity.test.ts
// The checkout needs its locked Bun dependencies. OPENCODE_PLUGIN_BIN can override the host's compiled dist asset.
test.skipIf(!baseline || !v1 || !v2)(
	"bundled V1 and executable V2 run equivalent read, resume and schema turns",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "archon-opencode-parity-"));
		const receipt = `parity-${crypto.randomUUID()}`;
		type Evidence = {
			read: boolean;
			resume: boolean;
			schema: boolean;
			instructions: boolean;
		};
		let phase: "read" | "resume" | "schema" = "read";
		let context: Evidence = {
			read: false,
			resume: false,
			schema: false,
			instructions: false,
		};
		const backend = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (new URL(req.url).pathname !== "/v1/chat/completions")
					return new Response(null, { status: 404 });
				const body: CompletionRequest = await req.json();
				const fromUser = body.messages
					.filter((m) => m.role === "user")
					.map((m) => JSON.stringify(m.content))
					.join("\n");
				const includesPrompt = fromUser.includes(
					phase === "read"
						? readPrompt
						: phase === "resume"
							? resumePrompt
							: schemaPrompt,
				);
				const nativeTools = body.tools?.map((t) => t.function) ?? [];
				const read = nativeTools.find((t) => t.name === "read");
				const submit = nativeTools.find(
					(t) =>
						t.name === "archon_submit_result" || t.name === "StructuredOutput",
				);
				// Both native runtimes may schedule title or summary requests outside the workflow turn.
				if (!includesPrompt || (phase === "read" && !read))
					return answer(body, "fixture title");
				if (body.model !== nativeModel)
					return new Response(null, { status: 422 });
				context.instructions ||= JSON.stringify(
					body.messages.filter((m) => m.role === "system"),
				).includes(system);
				if (phase === "read") {
					context.read ||= body.messages.some(
						(m) =>
							m.role === "tool" && JSON.stringify(m.content).includes(receipt),
					);
					if (!context.read && read) {
						const fields = read.parameters.properties;
						const key =
							fields && typeof fields === "object" && "filePath" in fields
								? "filePath"
								: "path";
						return callTool(body, read.name, { [key]: "fixture.txt" });
					}
					return answer(body, receipt);
				}
				if (phase === "resume") {
					context.resume ||= body.messages.some(
						(m) =>
							m.role === "assistant" &&
							JSON.stringify(m.content).includes(receipt),
					);
					return answer(
						body,
						context.resume ? "history verified" : "history missing",
					);
				}
				if (submit && !body.messages.some((m) => m.role === "tool")) {
					const fields = submit.parameters.properties;
					context.schema =
						!!fields && typeof fields === "object" && "answer" in fields;
					return callTool(body, submit.name, { answer: receipt });
				}
				return answer(body, "complete");
			},
		});
		try {
			const runs = [];
			for (const [version, bin] of [
				[1, v1!],
				[2, v2!],
			] as const) {
				const rootForVersion = join(root, `v${version}`);
				const binary = resolve(bin);
				const { env, cwd } = await fixtureEnv(
					rootForVersion,
					binary,
					version,
					`${backend.url.origin}/v1`,
				);
				if (version === 1 && process.platform !== "win32") {
					for (const tool of ["lsof", "fuser"]) {
						expect(Bun.which(tool, { PATH: env.PATH })).toBeNull();
					}
				}
				const cli = Bun.spawnSync([binary, "--version"], { env, cwd });
				expect(cli.exitCode).toBe(0);
				const reportedVersion = cli.stdout.toString().trim();
				if (version === 1) expect(reportedVersion).toBe("1.19.6");
				else
					expect(["opencode v2.4.3", "opencode v2.5.1"]).toContain(
						reportedVersion,
					);
				await writeFile(join(cwd, "fixture.txt"), receipt);
				const opts: SendQueryOptions = {
					model: `fixture/${nativeModel}`,
					systemPrompt: system,
				};
				context = {
					read: false,
					resume: false,
					schema: false,
					instructions: false,
				};
				phase = "read";
				const read = await runQuery(version, env, {
					cwd,
					prompt: readPrompt,
					options: opts,
				});
				const result = resultOf(read);
				expect(result.sessionId).toBeTruthy();
				expect(context.read).toBe(true);
				phase = "resume";
				const resumed = await runQuery(version, env, {
					cwd,
					prompt: resumePrompt,
					options: opts,
					resume: result.sessionId,
				});
				phase = "schema";
				const structured = await runQuery(version, env, {
					cwd,
					prompt: schemaPrompt,
					options: { ...opts, outputFormat: { type: "json_schema", schema } },
				});
				const history = resultOf(resumed);
				const structuredResult = resultOf(structured);
				expect(history.sessionId).toBe(result.sessionId);
				expect(history.resumed).toBe(true);
				expect(context.schema).toBe(true);
				if (version === 1) {
					// The baseline reads info.structured_output. OpenCode 1.19.6 persists the answer on info.structured.
					const db = new Database(
						join(env.XDG_DATA_HOME, "opencode", "opencode.db"),
						{ readonly: true },
					);
					try {
						expect(
							db
								.query(
									"SELECT json_extract(data, '$.structured.answer') AS answer FROM message WHERE session_id = ? AND json_type(data, '$.structured') = 'object'",
								)
								.get(structuredResult.sessionId!),
						).toEqual({ answer: receipt });
					} finally {
						db.close();
					}
					expect(structuredResult.structuredOutput).toBeUndefined();
				} else
					expect(structuredResult.structuredOutput).toEqual({
						answer: receipt,
					});
				expect(context).toMatchObject({
					read: true,
					resume: true,
					schema: true,
					instructions: true,
				});
				const tool = read.find((c) => c.type === "tool_call");
				const done = read.find((c) => c.type === "tool_call_update");
				expect(done?.toolCallId).toBe(tool?.toolCallId);
				const answers = read
					.filter((chunk) => chunk.type === "agent_message_chunk")
					.map((chunk) => chunk.text);
				const recalls = resumed
					.filter((chunk) => chunk.type === "agent_message_chunk")
					.map((chunk) => chunk.text);
				// V1 can drain a user text part at idle if its event reached the subscription.
				if (version === 1) {
					expect([[receipt], [receipt, readPrompt]]).toContainEqual(answers);
					expect([
						["history verified"],
						["history verified", resumePrompt],
					]).toContainEqual(recalls);
				} else {
					expect(answers).toEqual([receipt]);
					expect(recalls).toEqual(["history verified"]);
				}
				if (version === 2)
					expect(result.resolvedModel?.id).toBe(`fixture/${nativeModel}`);
				runs.push({
					tool: tool?.name,
					status: done?.status,
					model: result.resolvedModel?.id.replace(/^fixture\//, ""),
					input: result.tokens?.input,
					output: result.tokens?.output,
					total: result.tokens?.total,
					costNanodollars: Math.round((result.cost ?? NaN) * 1_000_000_000),
					stop: result.stopReason,
				});
				expect(runs.at(-1)).toMatchObject({
					tool: "read",
					status: "completed",
					model: nativeModel,
					input: 14,
					output: 6,
					total: 20,
					costNanodollars: 26_000,
					stop: "end_turn",
				});
			}
			expect(runs[1]).toEqual(runs[0]);
		} finally {
			backend.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	},
	180_000,
);
