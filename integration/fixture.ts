import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { gunzipSync } from "node:zlib";
import {
	connectProvider,
	type ProviderLog,
} from "@archon/provider-contract/plugin";
import { providerAssetName } from "../scripts/release";

export interface CompletionRequest {
	model: string;
	reasoning_effort?: string;
	thinking?: unknown;
	messages: {
		role: string;
		content: unknown;
		tool_calls?: unknown;
		tool_call_id?: string;
	}[];
	tools?: {
		type: string;
		function: {
			name: string;
			parameters: Record<string, unknown>;
			strict?: boolean;
		};
	}[];
	tool_choice?: unknown;
}
export interface Fixture {
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** The OpenCode executable the service under test runs, as an absolute path. */
	cli: string;
	connect(onLog?: (record: ProviderLog) => void): Promise<{
		client: Awaited<ReturnType<typeof connectProvider>>;
		close: () => Promise<void>;
	}>;
}

// Protocol 8 sends scope on the wire. The child already has the fixture env.
// https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/provider-contract/src/plugin/connect.ts
export async function installModels(
	client: Awaited<ReturnType<typeof connectProvider>>,
	signal: AbortSignal,
) {
	const catalog = await client.listModels({
		scope: "install",
		env: {},
		signal,
	});
	if (catalog.state !== "models")
		throw new Error(`Expected install models, got ${catalog.state}`);
	return catalog.models;
}

function completion(req: CompletionRequest, delta: object, finish: string) {
	const id = `chatcmpl-${crypto.randomUUID()}`;
	const encode = (payload: object, reason: string | null) =>
		"data: " +
		JSON.stringify({
			id,
			object: "chat.completion.chunk",
			created: 1700000000,
			model: req.model,
			choices: [{ index: 0, delta: payload, finish_reason: reason }],
			...(reason
				? {
						usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
					}
				: {}),
		}) +
		"\n\n";
	return new Response(
		encode({ role: "assistant" }, null) +
			encode(delta, null) +
			encode({}, finish) +
			"data: [DONE]\n\n",
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}
export function answer(req: CompletionRequest, text: string) {
	return completion(req, { content: text }, "stop");
}
export function callTool(
	req: CompletionRequest,
	name: string,
	input: Record<string, unknown>,
	id = "call-fixture",
) {
	return completion(
		req,
		{
			tool_calls: [
				{
					index: 0,
					id,
					type: "function",
					function: { name, arguments: JSON.stringify(input) },
				},
			],
		},
		"tool_calls",
	);
}

export interface RequestMeta {
	/** `content-encoding` the stub backend received, or null when the body was plain. */
	contentEncoding: string | null;
	/** Bytes the stub backend received. */
	byteLength: number;
	/** Bytes the same body would take as plain JSON. */
	bodyLength: number;
}

export async function withFixture<RequestBody = CompletionRequest>(
	handler: (
		req: RequestBody,
		signal: AbortSignal,
		meta: RequestMeta,
	) => Response | Promise<Response>,
	body: (fixture: Fixture) => Promise<void>,
	extraConfig: Record<string, unknown> = {},
	extraEnv: Record<string, string> = {},
	provider: {
		package?: string;
		path?: string;
		settings?: Record<string, unknown>;
	} = {},
) {
	const cli = process.env.OPENCODE_V2_BIN || Bun.which("opencode");
	if (!cli)
		throw new Error(
			"Set OPENCODE_V2_BIN to an installed OpenCode V2 executable",
		);
	if (!["opencode", "opencode.exe"].includes(basename(cli)))
		throw new Error("OPENCODE_V2_BIN must name an opencode executable");
	await access(cli, constants.X_OK);
	const binary = join(import.meta.dirname, "..", "dist", providerAssetName());
	await access(binary, constants.X_OK).catch(() => {
		throw new Error(
			`Provider binary missing at ${binary}. Run bun run build before the integration suite.`,
		);
	});
	const cliPath = dirname(resolve(cli)) + delimiter + (process.env.PATH ?? "");
	const cleanup = new AsyncDisposableStack();
	const failures: unknown[] = [];
	let bodyError: unknown;
	let bodyFailed = false;
	try {
		const root = await mkdtemp(join(tmpdir(), "archon-opencode-integration-"));
		cleanup.defer(() => rm(root, { recursive: true, force: true }));
		const cwd = join(root, "checkout");
		const config = join(root, "config", "opencode");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			// Allow the cancellation fixture to hold a request until the client aborts it.
			idleTimeout: 30,
			async fetch(req) {
				if (
					new URL(req.url).pathname !==
					(provider.path ?? "/v1/chat/completions")
				)
					return new Response(null, { status: 404 });
				try {
					const encoding = req.headers.get("content-encoding");
					const raw = new Uint8Array(await req.arrayBuffer());
					const body = JSON.parse(
						encoding === "gzip"
							? gunzipSync(raw).toString("utf8")
							: new TextDecoder().decode(raw),
					);
					return await handler(body, req.signal, {
						contentEncoding: encoding,
						byteLength: raw.byteLength,
						bodyLength: Buffer.byteLength(JSON.stringify(body)),
					});
				} catch (cause) {
					failures.push(cause);
					return Response.json(
						{ error: { message: "Fixture assertion failed" } },
						{ status: 400 },
					);
				}
			},
		});
		cleanup.defer(() => server.stop(true));
		const closers = new Set<() => Promise<void>>();
		cleanup.defer(async () => {
			await Promise.all(
				Array.from(closers, async (close) => {
					try {
						await close();
					} catch (cause) {
						// An automatic close must not replace the body's failure. Record it and
						// aggregate after disposal instead.
						failures.push(cause);
					}
				}),
			);
		});
		// The child receives only fixture paths and credentials. Its provider policies
		// prohibit every backend except the local HTTP server.
		const env: NodeJS.ProcessEnv = {
			HOME: root,
			USERPROFILE: root,
			PATH: cliPath,
			LANG: "en_US.UTF-8",
			TERM: "dumb",
			...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
			XDG_CONFIG_HOME: join(root, "config"),
			XDG_DATA_HOME: join(root, "data"),
			XDG_STATE_HOME: join(root, "state"),
			XDG_CACHE_HOME: join(root, "cache"),
			OPENCODE_DISABLE_MODELS_FETCH: "1",
			OPENCODE_DISABLE_FILEWATCHER: "1",
			HTTP_PROXY: "http://127.0.0.1:1",
			HTTPS_PROXY: "http://127.0.0.1:1",
			NO_PROXY: "127.0.0.1,localhost",
			FIXTURE_MODEL_KEY: "fixture-only",
			...extraEnv,
		};
		async function connect(onLog?: (record: ProviderLog) => void) {
			const child = spawn(binary, [], {
				cwd,
				env,
				stdio: ["pipe", "pipe", "inherit"],
			});
			const exited = new Promise<void>((resolve, reject) => {
				child.once("error", reject);
				child.once("close", (code, signal) =>
					code === 0
						? resolve()
						: reject(new Error(`Provider exited (${signal ?? code})`)),
				);
			});
			void exited.catch(() => {});
			let client: Awaited<ReturnType<typeof connectProvider>> | undefined;
			async function close() {
				if (!closers.delete(close)) return;
				const terminate = setTimeout(() => child.kill("SIGTERM"), 2000);
				const force = setTimeout(() => child.kill("SIGKILL"), 5000);
				try {
					await client?.close();
				} finally {
					child.stdin.end();
					try {
						await exited;
					} finally {
						clearTimeout(terminate);
						clearTimeout(force);
					}
				}
			}
			closers.add(close);
			client = await connectProvider(
				{
					readable: Readable.toWeb(child.stdout),
					writable: Writable.toWeb(child.stdin),
				},
				{ onLog },
			);
			return { client, close };
		}
		await Promise.all([mkdir(cwd), mkdir(config, { recursive: true })]);
		await writeFile(
			join(config, "opencode.json"),
			JSON.stringify({
				update: "disable",
				share: "disabled",
				snapshots: false,
				experimental: { full_codemode: false },
				providers: {
					fixture: {
						name: "Fixture",
						env: ["FIXTURE_MODEL_KEY"],
						package:
							provider.package ?? "@opencode/ai/providers/openai-compatible",
						settings: {
							baseURL: `${server.url.origin}/v1`,
							...provider.settings,
						},
						models: {
							"org/model": { name: "Fixture model" },
							alternate: { name: "Alternate" },
						},
					},
				},
				policies: [
					{ action: "provider.use", resource: "*", effect: "deny" },
					{ action: "provider.use", resource: "fixture", effect: "allow" },
				],
				...extraConfig,
			}),
		);
		await body({ cwd, env, cli: resolve(cli), connect });
	} catch (cause) {
		bodyError = cause;
		bodyFailed = true;
	} finally {
		try {
			await cleanup.disposeAsync();
		} catch (cause) {
			failures.push(cause);
		}
	}
	if (bodyFailed && failures.length)
		throw new AggregateError([bodyError, ...failures], "Fixture failed");
	if (bodyFailed) throw bodyError;
	if (failures.length)
		throw new AggregateError(failures, "Model endpoint fixture failed");
}
