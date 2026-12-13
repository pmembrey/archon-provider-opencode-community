import { expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnMessageQueue } from "@archon/provider-contract";
import { OpenCode } from "@opencode/client";
import { streamSession, withService } from "../src/runtime";

const cwd = await realpath(tmpdir());
const session = { id: "new-session", location: { directory: cwd }, time: {} };
const base = {
	prompt: "first task",
	cwd,
	model: { providerID: "custom", id: "org/model" },
	options: {},
};

function endpoint(
	lookup?: Response,
	mode:
		| "complete"
		| "steering"
		| "hang"
		| "disconnect"
		| "queued-interrupt"
		| "queued-interrupt-cancel-fails"
		| "queued-interrupt-cancel-gone"
		| "queued-interrupt-cancel-still-queued"
		| "queued-interrupt-delivery-between-reads"
		| "queued-interrupt-message-unknown" = "complete",
) {
	const requests: Request[] = [];
	const started = Promise.withResolvers<void>();
	const steered = Promise.withResolvers<void>();
	let source!: ReadableStreamDefaultController<Uint8Array>;
	let seq = 0;
	let streamClosed = false;
	function event(type: string, data: object) {
		const id = String(++seq);
		const body = {
			type,
			id,
			created: seq,
			data,
			durable: { aggregateID: session.id, seq, version: 1 },
		};
		source.enqueue(
			new TextEncoder().encode(`data: ${JSON.stringify(body)}\n\n`),
		);
	}
	const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		requests.push(req);
		const path = new URL(req.url).pathname;
		if (
			path === "/api/session/previous" ||
			(lookup && path === `/api/session/${session.id}`)
		)
			return lookup!;
		if (path === "/api/session" && req.method === "POST")
			return Response.json({ data: session });
		if (path === "/api/agent")
			return Response.json({
				data: [{ id: "native-default", mode: "primary", hidden: false }],
			});
		if (path.endsWith("/model") || path.endsWith("/agent"))
			return new Response(null, { status: 204 });
		if (path === "/api/event") {
			return new Response(
				new ReadableStream({
					start(controller) {
						source = controller;
						event("server.connected", {});
						req.signal.addEventListener(
							"abort",
							() => {
								if (!streamClosed) controller.close();
							},
							{
								once: true,
							},
						);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		}
		if (path.includes("/message/") && req.method === "GET") {
			if (mode === "queued-interrupt-message-unknown")
				return Response.json(
					{ error: { message: "message store unavailable" } },
					{ status: 500 },
				);
			if (
				mode === "queued-interrupt-cancel-fails" ||
				mode === "queued-interrupt-delivery-between-reads"
			)
				return Response.json({
					data: {
						id: "this-prompt",
						sessionID: session.id,
						time: { created: 1 },
						type: "user",
						text: "first task",
					},
				});
			return Response.json(
				{
					_tag: "MessageNotFoundError",
					sessionID: session.id,
					messageID: "this-prompt",
					message: "Message not found",
				},
				{ status: 404 },
			);
		}
		if (path.endsWith("/inbox") && req.method === "GET")
			return Response.json({
				data:
					mode === "queued-interrupt-cancel-still-queued" ||
					mode === "queued-interrupt-delivery-between-reads"
						? [
								{
									id: "this-prompt",
									sessionID: session.id,
									time: { created: 1 },
									type: "user",
									payload: { text: "first task" },
									delivery: "queue",
								},
							]
						: [],
			});
		if (path.includes("/inbox/") && req.method === "DELETE") {
			if (mode.startsWith("queued-interrupt-cancel"))
				return Response.json(
					{ error: { message: "cancel failed" } },
					{ status: 500 },
				);
			return new Response(null, { status: 204 });
		}
		if (path.endsWith("/prompt")) {
			// session.prompt accepts caller-chosen IDs. As observed in 2.4.3
			// and 2.5.1, resume:false leaves undelivered input in the inbox.
			if (mode === "steering") {
				const input = await req.clone().json();
				if (input.delivery === "steer") {
					const sessionID = session.id;
					const inboxID = input.id;
					steered.resolve();
					if (input.text === "refused")
						return Response.json(
							{ _tag: "ConflictError", message: "conflict" },
							{ status: 409 },
						);
					const item = {
						type: "user",
						delivery: "steer",
						payload: { text: input.text, metadata: input.metadata },
					};
					event("session.inbox.enqueued", { sessionID, inboxID, item });
					if (input.text === "cancelled")
						event("session.inbox.cancelled", { sessionID, inboxID });
					if (input.text === "received")
						event("session.inbox.delivered", { sessionID, inboxID });
					if (input.text === "late") {
						event("session.inbox.delivered", {
							sessionID: "unrelated",
							inboxID,
						});
						event("session.execution.succeeded", { sessionID });
					}
					return Response.json({ data: { id: inboxID, sessionID, ...item } });
				}
			}
			const inboxID = "this-prompt";
			const sessionID = session.id;
			event("session.inbox.enqueued", {
				sessionID,
				inboxID,
				item: {
					type: "user",
					payload: { text: "first task" },
					delivery: "queue",
				},
			});
			event("session.execution.started", { sessionID });
			if (!mode.startsWith("queued-interrupt"))
				event("session.inbox.delivered", { sessionID, inboxID });
			started.resolve();
			if (mode.startsWith("queued-interrupt"))
				event("session.execution.interrupted", { sessionID, reason: "user" });
			if (mode === "complete")
				event("session.execution.succeeded", { sessionID });
			if (mode === "disconnect") {
				const assistantMessageID = "response";
				event("session.step.started", {
					sessionID,
					assistantMessageID,
					model: { providerID: "custom", id: "org/model" },
				});
				event("session.step.ended", {
					sessionID,
					assistantMessageID,
					finish: "tool-calls",
					cost: 0.1,
					tokens: {
						input: 12,
						output: 4,
						reasoning: 0,
						cache: { read: 0, write: 0 },
					},
				});
				streamClosed = true;
				source.close();
			}
			return Response.json({ data: { id: inboxID, sessionID } });
		}
		if (path.endsWith("/interrupt") && mode === "disconnect")
			throw new Error("connection lost");
		if (path.endsWith("/interrupt"))
			return Response.json({ interrupted: true });
		throw new Error(`Unexpected path ${path}`);
	};
	return {
		client: OpenCode.make({
			baseUrl: "http://fixture",
			fetch: Object.assign(fetcher, { preconnect: fetch.preconnect }),
		}),
		requests,
		started: started.promise,
		steered: steered.promise,
	};
}

test("confirms the native session before prompting and correlates eager events from the inbox", async () => {
	const native = endpoint();
	const turn = streamSession(native.client, base);
	expect((await turn.next()).value).toEqual({
		type: "session",
		sessionId: session.id,
	});
	expect(native.requests.map((req) => new URL(req.url).pathname)).toEqual([
		"/api/session",
	]);
	expect(await native.requests[0]!.json()).toMatchObject({
		title: "Archon workflow",
		model: { providerID: "custom", id: "org/model" },
		location: { directory: cwd },
	});
	const chunks = await Array.fromAsync(turn);
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		sessionId: session.id,
	});
	expect(chunks.at(-1)).not.toHaveProperty("resumed");
	expect(chunks.at(-1)).not.toHaveProperty("failure");
});

test("invalid output schemas fail before submitting or creating a native session", async () => {
	const native = endpoint();
	const chunks = await Array.fromAsync(
		streamSession(native.client, {
			...base,
			options: {
				outputFormat: { type: "json_schema", schema: { type: "unsupported" } },
			},
		}),
	);
	expect(native.requests).toHaveLength(0);
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "misconfigured" },
	});
});

test("a missing source starts fresh but a failed lookup does not", async () => {
	const missing = endpoint(
		Response.json(
			{
				_tag: "SessionNotFoundError",
				sessionID: "previous",
				message: "missing",
			},
			{ status: 404 },
		),
	);
	const chunks = await Array.fromAsync(
		streamSession(missing.client, { ...base, resumeSessionId: "previous" }),
	);
	expect(chunks[0]).toMatchObject({
		type: "warning",
		code: "opencode.resume_failed",
	});
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		resumed: false,
		sessionId: session.id,
	});
	const denied = endpoint(
		Response.json(
			{ _tag: "UnauthorizedError", message: "declined" },
			{ status: 401 },
		),
	);
	const failed = await Array.fromAsync(
		streamSession(denied.client, { ...base, resumeSessionId: "previous" }),
	);
	expect(failed.at(-1)).toMatchObject({ type: "result", isError: true });
	expect(denied.requests).toHaveLength(1);
});

test("an incomplete native resume response fails without creating a replacement session", async () => {
	for (const data of [
		null,
		{ ...session, location: null },
		{ ...session, location: {} },
	]) {
		const native = endpoint(Response.json({ data }));
		const chunks = await Array.fromAsync(
			streamSession(native.client, { ...base, resumeSessionId: "previous" }),
		);
		expect(chunks.at(-1)).toMatchObject({
			type: "result",
			isError: true,
			failure: {
				evidence:
					"OpenCode did not return the resumed session's working directory",
			},
		});
		expect(native.requests).toHaveLength(1);
	}
});

test("resuming switches the model and agent before the prompt", async () => {
	const native = endpoint(
		Response.json({
			data: {
				...session,
				model: { providerID: "other", id: "old" },
				agent: "old",
			},
		}),
	);
	const chunks = await Array.fromAsync(
		streamSession(
			native.client,
			{ ...base, resumeSessionId: session.id },
			"review",
		),
	);
	const actions = native.requests.map((req) =>
		new URL(req.url).pathname.split("/").pop(),
	);
	expect(actions.indexOf("agent")).toBeGreaterThan(0);
	expect(actions.indexOf("model")).toBeGreaterThan(0);
	expect(actions.at(-1)).toBe("prompt");
	expect(chunks.at(-1)).toMatchObject({ resumed: true, sessionId: session.id });
});

test("a resumed unnamed turn restores the native default when the previous turn's generated agent is gone", async () => {
	const native = endpoint(
		Response.json({ data: { ...session, agent: "one-turn-agent" } }),
	);
	const chunks = await Array.fromAsync(
		streamSession(native.client, { ...base, resumeSessionId: session.id }),
	);
	const switched = native.requests.find(
		(req) =>
			req.method === "POST" && new URL(req.url).pathname.endsWith("/agent"),
	);
	expect(await switched?.json()).toEqual({ agent: "native-default" });
	expect(chunks.at(-1)).toMatchObject({ type: "result", resumed: true });
});

test("an active session cannot be resumed", async () => {
	const native = endpoint(
		Response.json({ data: { ...session, time: { busy: 20, idle: 12 } } }),
	);
	const chunks = await Array.fromAsync(
		streamSession(native.client, { ...base, resumeSessionId: session.id }),
	);
	expect(chunks.at(-1)).toMatchObject({ isError: true });
	expect(native.requests).toHaveLength(1);
});

test("a different or removed checkout follows the missing-source policy before any mutation", async () => {
	for (const directory of ["/", join(cwd, crypto.randomUUID())]) {
		for (const forkSession of [undefined, false, true]) {
			const native = endpoint(
				Response.json({
					data: { ...session, id: "previous", location: { directory } },
				}),
			);
			const chunks = await Array.fromAsync(
				streamSession(native.client, {
					...base,
					resumeSessionId: "previous",
					options: { forkSession },
				}),
			);
			if (forkSession !== undefined) {
				expect(chunks.at(-1)).toMatchObject({
					isError: true,
					sessionNotFound: true,
				});
				expect(native.requests).toHaveLength(1);
				continue;
			}
			expect(chunks[0]).toMatchObject({
				type: "warning",
				code: "opencode.resume_failed",
			});
			expect(chunks.at(-1)).toMatchObject({
				resumed: false,
				sessionId: session.id,
			});
			expect(await native.requests[1].json()).toMatchObject({
				location: { directory: cwd },
			});
			expect(
				native.requests.slice(1).some((req) => req.url.includes("previous")),
			).toBe(false);
		}
	}
});

test("a broken event connection preserves partial usage even when the interrupt endpoint is gone", async () => {
	const native = endpoint(undefined, "disconnect");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		failure: { class: "transient" },
		cost: 0.1,
		tokens: { input: 12, output: 4 },
	});
	expect(
		chunks.some(
			(chunk) =>
				chunk.type === "warning" && chunk.code === "opencode.interrupt_failed",
		),
	).toBe(true);
});

test("cancelling one open stream interrupts only its native session", async () => {
	const stopped = endpoint(undefined, "hang");
	const survivor = endpoint();
	const controller = new AbortController();
	const cancelled = Array.fromAsync(
		streamSession(stopped.client, {
			...base,
			options: { abortSignal: controller.signal },
		}),
	);
	const other = Array.fromAsync(streamSession(survivor.client, base));
	await stopped.started;
	controller.abort(new Error("stop this turn"));
	await expect(cancelled).rejects.toThrow("stop this turn");
	expect(stopped.requests.map((req) => new URL(req.url).pathname)).toContain(
		"/api/session/new-session/interrupt",
	);
	expect((await other).at(-1)).toMatchObject({
		type: "result",
		sessionId: session.id,
	});
	expect(
		survivor.requests.map((req) => new URL(req.url).pathname),
	).not.toContain("/api/session/new-session/interrupt");
});

test("owned stdio services exit on normal return and cancellation, leaving a concurrent service alive", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-service-"));
	try {
		const exe = join(dir, "opencode");
		await writeFile(
			exe,
			`#!${process.execPath}
if (!process.argv.includes("--stdio") || !process.env.OPENCODE_PASSWORD) process.exit(2);
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>Response.json({pid:process.pid,version:"2.4.3"})});
console.log(JSON.stringify({url:server.url.origin}));
process.stdin.on('end',()=>process.exit(0));process.stdin.resume();`,
		);
		await chmod(exe, 0o755);
		const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
		const controller = new AbortController();
		const entered = Promise.withResolvers<number>();
		const second = Promise.withResolvers<number>();
		const finish = Promise.withResolvers<void>();
		const one = withService(cwd, env, controller.signal, async (client) => {
			entered.resolve((await client.server.info()).pid);
			await new Promise<void>((_, reject) =>
				controller.signal.addEventListener(
					"abort",
					() => reject(controller.signal.reason),
					{ once: true },
				),
			);
		});
		const two = withService(cwd, env, undefined, async (client) => {
			second.resolve((await client.server.info()).pid);
			await finish.promise;
			return (await client.server.info()).pid;
		});
		const [firstPID, secondPID] = await Promise.all([
			entered.promise,
			second.promise,
		]);
		expect(firstPID).not.toBe(secondPID);
		controller.abort(new Error("lease cancelled"));
		await expect(one).rejects.toThrow("lease cancelled");
		expect(() => process.kill(firstPID, 0)).toThrow();
		expect(() => process.kill(secondPID, 0)).not.toThrow();
		finish.resolve();
		expect(await two).toBe(secondPID);
		expect(() => process.kill(secondPID, 0)).toThrow();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 12000);

test("model discovery retries a pre-address startup exit once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-retry-"));
	try {
		const starts = join(dir, "starts");
		const cold = join(dir, "cold");
		const exe = join(dir, "opencode");
		await writeFile(
			exe,
			`#!${process.execPath}
import { appendFileSync, mkdirSync } from 'node:fs';
appendFileSync(${JSON.stringify(starts)}, 'start\\n');
try { mkdirSync(${JSON.stringify(cold)}); process.exit(1); } catch {}
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>Response.json({pid:process.pid,version:"2.4.3"})});
console.log(JSON.stringify({url:server.url.origin}));
process.stdin.on('end',()=>process.exit(0));process.stdin.resume();`,
		);
		await chmod(exe, 0o755);
		const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
		expect(
			await withService(cwd, env, undefined, async () => "discovered", {
				retryStartup: true,
			}),
		).toBe("discovered");
		expect((await Bun.file(starts).text()).trim().split("\n")).toHaveLength(2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("a scope or catalog error after startup does not start another service", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-retry-"));
	try {
		const starts = join(dir, "starts");
		const exe = join(dir, "opencode");
		await writeFile(
			exe,
			`#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(starts)}, 'start\\n');
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>Response.json({pid:process.pid,version:"2.4.3"})});
console.log(JSON.stringify({url:server.url.origin}));
process.stdin.on('end',()=>process.exit(0));process.stdin.resume();`,
		);
		await chmod(exe, 0o755);
		const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
		await expect(
			withService(
				cwd,
				env,
				undefined,
				async () => {
					throw new Error("catalog failed");
				},
				{ retryStartup: true },
			),
		).rejects.toThrow("catalog failed");
		expect((await Bun.file(starts).text()).trim().split("\n")).toHaveLength(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("a cancelled startup does not retry", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-retry-"));
	try {
		const starts = join(dir, "starts");
		const exe = join(dir, "opencode");
		await writeFile(
			exe,
			`#!/bin/sh
printf 'start\\n' >> "$ARCHON_STARTS"
cat >/dev/null
`,
		);
		await chmod(exe, 0o755);
		const env = {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
			ARCHON_STARTS: starts,
		};
		const controller = new AbortController();
		const pending = withService(
			cwd,
			env,
			controller.signal,
			async () => "unreachable",
			{ retryStartup: true },
		);
		setTimeout(() => controller.abort(new Error("cancelled")), 200);
		await expect(pending).rejects.toThrow("cancelled");
		expect((await Bun.file(starts).text()).trim().split("\n")).toHaveLength(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("invalid service JSON and URLs cannot leak diagnostics or trigger retries", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-retry-"));
	try {
		const starts = join(dir, "starts");
		const exe = join(dir, "opencode");
		await writeFile(
			exe,
			`#!/bin/sh
printf 'start\\n' >> "$ARCHON_STARTS"
echo "$ARCHON_ADDRESS"
cat >/dev/null
`,
		);
		await chmod(exe, 0o755);
		const env = {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
			ARCHON_STARTS: starts,
		};
		for (const ARCHON_ADDRESS of [
			"secret",
			JSON.stringify({ url: "secret" }),
		]) {
			await expect(
				withService(
					cwd,
					{ ...env, ARCHON_ADDRESS },
					undefined,
					async () => "unreachable",
					{
						retryStartup: true,
					},
				),
			).rejects.toThrow(
				/^OpenCode returned an invalid loopback service address$/,
			);
		}
		expect((await Bun.file(starts).text()).trim().split("\n")).toHaveLength(2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("an interruption before delivery withdraws the queued prompt and settles", async () => {
	const native = endpoint(undefined, "queued-interrupt");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	expect(chunks.at(-1)).toMatchObject({
		type: "result",
		sessionId: session.id,
		isError: true,
		failure: { class: "unknown" },
	});
	expect(chunks.at(-1)).toHaveProperty("errors");
	const result = chunks.at(-1);
	if (result?.type !== "result") throw new Error("missing result");
	expect(result.errors?.join(" ")).toContain("interrupted another execution");
	expect(result.errors?.join(" ")).toContain("withdrawing");
	expect(
		native.requests.map((req) => `${req.method} ${new URL(req.url).pathname}`),
	).toContain(`DELETE /api/session/${session.id}/inbox/this-prompt`);
});

test("a delivered prompt is reported as possibly run, never as withdrawn", async () => {
	const native = endpoint(undefined, "queued-interrupt-cancel-fails");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	const result = chunks.at(-1);
	expect(result).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "unknown" },
	});
	if (result?.type !== "result") throw new Error("missing result");
	expect(result.errors?.join(" ")).toContain("delivered this turn's prompt");
	expect(result.errors?.join(" ")).toContain("may already have run");
	expect(result.errors?.join(" ")).not.toContain(
		"withdrawing this turn's queued",
	);
	expect(
		native.requests.map((req) => `${req.method} ${new URL(req.url).pathname}`),
	).toContain(`GET /api/session/${session.id}/message/this-prompt`);
});

test("an unreadable message store is reported as possibly run", async () => {
	const native = endpoint(undefined, "queued-interrupt-message-unknown");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	const result = chunks.at(-1);
	expect(result).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "unknown" },
	});
	if (result?.type !== "result") throw new Error("missing result");
	expect(result.errors?.join(" ")).toContain("could not confirm");
	expect(result.errors?.join(" ")).toContain("may already have run");
});

test("a failed cancel that removed the prompt still reports the withdrawal", async () => {
	const native = endpoint(undefined, "queued-interrupt-cancel-gone");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	const result = chunks.at(-1);
	expect(result).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "unknown" },
	});
	if (result?.type !== "result") throw new Error("missing result");
	expect(result.errors?.join(" ")).toContain("interrupted another execution");
	expect(result.errors?.join(" ")).not.toContain("could not confirm");
});

test("a failed cancel that leaves the prompt queued warns it may run later", async () => {
	const native = endpoint(undefined, "queued-interrupt-cancel-still-queued");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	const result = chunks.at(-1);
	expect(result).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "unknown" },
	});
	if (result?.type !== "result") throw new Error("missing result");
	expect(result.errors?.join(" ")).toContain("still queued");
	expect(result.errors?.join(" ")).toContain("may run on a later request");
	expect(result.errors?.join(" ")).not.toContain("was withdrawn");
	expect(
		native.requests.map((req) => `${req.method} ${new URL(req.url).pathname}`),
	).toContain(`GET /api/session/${session.id}/inbox`);
});

test("a delivery between the inbox and message reads wins", async () => {
	const native = endpoint(undefined, "queued-interrupt-delivery-between-reads");
	const chunks = await Array.fromAsync(streamSession(native.client, base));
	const result = chunks.at(-1);
	expect(result).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "unknown" },
	});
	if (result?.type !== "result") throw new Error("missing result");
	expect(result.errors?.join(" ")).toContain("delivered this turn's prompt");
	expect(result.errors?.join(" ")).toContain("may already have run");
	const paths = native.requests.map(
		(req) => `${req.method} ${new URL(req.url).pathname}`,
	);
	const inboxRead = paths.indexOf(`GET /api/session/${session.id}/inbox`);
	const messageRead = paths.indexOf(
		`GET /api/session/${session.id}/message/this-prompt`,
	);
	expect(inboxRead).toBeGreaterThanOrEqual(0);
	expect(messageRead).toBeGreaterThan(inboxRead);
});

test("startup validates the running service version before scope or catalog work", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-version-"));
	try {
		const exe = join(dir, "opencode");
		await writeFile(
			exe,
			`#!${process.execPath}
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>Response.json({pid:process.pid,version:JSON.parse(process.env.VERSION)})});
console.log(JSON.stringify({url:server.url.origin}));
process.stdin.on('end',()=>process.exit(0));process.stdin.resume();`,
			{ mode: 0o755 },
		);
		for (const version of ["2.4.2", "3.0.0", "2.5.1 junk", null, 251]) {
			const env = {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
				VERSION: JSON.stringify(version),
			};
			let entered = false;
			await expect(
				withService(cwd, env, undefined, async () => {
					entered = true;
				}),
			).rejects.toThrow(/version|supported/);
			expect(entered).toBe(false);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

test("a mismatched, malformed or busy source cannot be forked or resumed", async () => {
	for (const data of [
		{ ...session, id: "wrong" },
		{ ...session, time: { busy: "2" } },
		{ ...session, time: null },
		{ ...session, time: { busy: 3, idle: 1 } },
	]) {
		for (const forkSession of [false, true]) {
			const native = endpoint(Response.json({ data }));
			const chunks = await Array.fromAsync(
				streamSession(native.client, {
					...base,
					resumeSessionId: session.id,
					options: { forkSession },
				}),
			);
			expect(chunks.at(-1)).toMatchObject({ type: "result", isError: true });
			expect(chunks.at(-1)).not.toHaveProperty("sessionId");
			expect(chunks.at(-1)).not.toHaveProperty("sessionNotFound");
			expect(native.requests).toHaveLength(1);
		}
	}
});

test("steering distinguishes delivery, native refusal, cancellation and late input", async () => {
	const native = endpoint(undefined, "steering");
	const turnMessages = createTurnMessageQueue();
	for (const text of ["refused", "cancelled", "received", "late"])
		turnMessages.push(text);
	const chunks = await Array.fromAsync(
		streamSession(
			native.client,
			{ ...base, options: { turnMessages } },
			undefined,
			{ archonTurn: "own-token" },
		),
	);
	const requests = native.requests
		.filter((r) => r.url.endsWith("/prompt"))
		.slice(1);
	const sent = await Promise.all(requests.map((r) => r.json()));
	expect(sent.map((input) => input.text)).toEqual([
		"refused",
		"cancelled",
		"received",
		"late",
	]);
	expect(new Set(sent.map((item) => item.id)).size).toBe(4);
	for (const input of sent)
		expect(input).toMatchObject({
			delivery: "steer",
			resume: false,
			metadata: { archonTurn: "own-token", archonSteer: true },
		});
	const warnings = chunks.filter(
		(c) => c.type === "warning" && c.code === "turn_message.refused",
	);
	expect(warnings).toHaveLength(3);
	expect(chunks.at(-1)).not.toHaveProperty("failure");
	expect(
		native.requests
			.filter((r) => r.method === "DELETE")
			.map((r) => r.url.split("/").pop()),
	).toEqual([sent[0].id, sent[3].id]);
	turnMessages.push("too late");
	turnMessages.close();
	await Bun.sleep(0);
	expect(native.requests.filter((r) => r.url.endsWith("/prompt"))).toHaveLength(
		5,
	);
});

test("aborting a turn withdraws its pending steering item and stops reading", async () => {
	const native = endpoint(undefined, "steering");
	const controller = new AbortController();
	const turnMessages = createTurnMessageQueue();
	turnMessages.push("queued");
	const running = Array.fromAsync(
		streamSession(
			native.client,
			{ ...base, options: { turnMessages, abortSignal: controller.signal } },
			undefined,
			{ archonTurn: "token" },
		),
	);
	await native.steered;
	controller.abort(new Error("cancel queued steer"));
	await expect(running).rejects.toThrow("cancel queued steer");
	turnMessages.close();
	const prompts = native.requests.filter((r) => r.url.endsWith("/prompt"));
	const queued = await prompts[1].json();
	expect(
		native.requests
			.filter((r) => r.method === "DELETE")
			.map((r) => r.url.split("/").pop()),
	).toEqual([queued.id]);
	expect(
		native.requests.filter((r) =>
			new URL(r.url).pathname.endsWith("/interrupt"),
		),
	).toHaveLength(1);
});

test("engine messages are not read before the initial prompt is delivered", async () => {
	const native = endpoint(undefined, "queued-interrupt");
	let reads = 0;
	async function* messages() {
		reads++;
		yield "unused";
	}
	const chunks = await Array.fromAsync(
		streamSession(native.client, {
			...base,
			options: { turnMessages: messages() },
		}),
	);
	expect(chunks.at(-1)).toMatchObject({ isError: true });
	expect(reads).toBe(0);
});

test("a fork must have independent lineage and only its own synthetic notice", async () => {
	// Shape recorded from 2.4.3 and 2.5.1. Vary one piece of the returned
	// fork or inbox at a time. No source mutations or inference are permitted.
	const source = { ...session, id: "source" };
	const branch = {
		...session,
		id: "branch",
		fork: {
			sessionID: source.id,
			boundary: { type: "through", messageID: "end" },
		},
	};
	const notice = {
		id: "msg_fork_notice_branch",
		sessionID: "branch",
		type: "synthetic",
		delivery: "steer",
	};
	for (const [fork, items, mayDelete, delivered] of [
		[{ ...branch, id: source.id }, [notice], false],
		[
			{ ...branch, fork: { ...branch.fork, sessionID: "other" } },
			[notice],
			false,
		],
		[{ ...branch, location: { directory: "/" } }, [notice], false],
		[branch, [], false],
		[branch, [notice, notice], false],
		[branch, [{ ...notice, id: "other" }], false],
		[branch, [{ ...notice, type: "user" }], false],
		[branch, [{ ...notice, sessionID: source.id }], false],
		[branch, [notice], true], // Native cancel returned success but the notice remains.
		[branch, [notice], true, true], // Already delivered, so the inbox is empty.
	] as const) {
		const requests: string[] = [];
		const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			const path = new URL(req.url).pathname;
			requests.push(`${req.method} ${path}`);
			if (path === "/api/session/source")
				return Response.json({ data: source });
			if (path === "/api/session/source/inbox")
				return Response.json({ data: [] });
			if (path === "/api/session/source/fork")
				return Response.json({ data: fork });
			if (path === "/api/session/branch/inbox")
				return Response.json({
					data:
						delivered && requests.some((r) => r.startsWith("DELETE "))
							? []
							: items,
				});
			if (path === "/api/session/branch/message/msg_fork_notice_branch")
				return Response.json({ data: notice });
			if (
				path === "/api/session/branch/inbox/msg_fork_notice_branch" &&
				req.method === "DELETE"
			)
				return new Response(null, { status: 204 });
			throw Error("Unexpected request");
		};
		const client = OpenCode.make({
			baseUrl: "http://fixture",
			fetch: Object.assign(fetcher, { preconnect: fetch.preconnect }),
		});
		const chunks = await Array.fromAsync(
			streamSession(client, {
				...base,
				resumeSessionId: source.id,
				options: { forkSession: true },
			}),
		);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({ type: "result", isError: true });
		expect(chunks[0]).not.toHaveProperty("sessionId");
		expect(requests.filter((r) => !r.startsWith("GET "))).toEqual([
			"POST /api/session/source/fork",
			...(mayDelete
				? ["DELETE /api/session/branch/inbox/msg_fork_notice_branch"]
				: []),
		]);
	}
});
