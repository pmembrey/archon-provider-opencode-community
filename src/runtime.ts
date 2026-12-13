import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import type {
	MessageChunk,
	ProviderFailure,
	ResultChunk,
} from "@archon/provider-contract";
import {
	isMessageNotFoundError,
	isPermissionNotFoundError,
	isSessionNotFoundError,
	OpenCode,
	type OpenCodeClient,
	type SessionInfo,
	type SessionPromptInput,
} from "@opencode/client";
import { prepareConfig } from "./config";
import { requireSupportedRuntime } from "./diagnose";
import { compileOutputSchema, failureFromError, ObservedTurn } from "./events";
import { EffortConfigurationError, modelWithEffort } from "./model";
import type { SessionArgs } from "./provider";
import { Steering, turnInputs } from "./steering";

class ServiceExit extends Error {
	constructor(
		readonly code: number | null,
		signal: NodeJS.Signals | null,
	) {
		super(`OpenCode service exited (${signal ?? code})`);
	}
}

// V2.3.2 migrations can race in a fresh shared native data directory. Before
// the stdio address exists there has been no session or model work, so a
// single retry is safe. Any other exit keeps its original failure.
function startupRetryReason(cause: unknown): string | undefined {
	if (!(cause instanceof ServiceExit)) return undefined;
	if (cause.code === null || cause.code === 0) return undefined;
	return cause.message;
}

function serviceAddress(line: string): URL {
	// Both parsers can quote the input in exceptions. Startup output can
	// include native configuration diagnostics and credential values.
	try {
		const address: unknown = JSON.parse(line);
		if (
			address &&
			typeof address === "object" &&
			"url" in address &&
			typeof address.url === "string"
		) {
			const url = new URL(address.url);
			if (
				url.protocol === "http:" &&
				url.hostname === "127.0.0.1" &&
				url.port &&
				!url.username &&
				!url.password
			)
				return url;
		}
	} catch {
		// Use the same local diagnostic for malformed and unsafe addresses.
	}
	throw new Error("OpenCode returned an invalid loopback service address");
}

async function openService(
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const password = randomBytes(32).toString("base64url");
	// OpenCode's stdio lease reports its private address as JSON, removes the lease
	// credential from the tool environment, and shuts down when stdin reaches EOF.
	const child = spawn(
		"opencode",
		["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
		{
			cwd,
			env: { ...env, OPENCODE_PASSWORD: password },
			stdio: ["pipe", "pipe", "ignore"],
		},
	);
	const ended = new AbortController();
	child.once("error", (cause) => ended.abort(cause));
	const exited = new Promise<void>((resolve) =>
		child.once("close", (code, sig) => {
			ended.abort(new ServiceExit(code, sig));
			resolve();
		}),
	);
	let closing: Promise<void> | undefined;
	function close() {
		closing ??= (async () => {
			child.stdin.end();
			const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
			try {
				await exited;
			} finally {
				clearTimeout(force);
			}
		})();
		return closing;
	}
	const startup = AbortSignal.any([
		ended.signal,
		AbortSignal.timeout(30_000),
		...(signal ? [signal] : []),
	]);
	const output = createInterface({ input: child.stdout });
	try {
		const [line] = await once(output, "line", { signal: startup });
		const url = serviceAddress(line);
		const auth = Buffer.from(`opencode:${password}`).toString("base64");
		const client = OpenCode.make({
			baseUrl: url.origin,
			headers: { authorization: `Basic ${auth}` },
		});
		// Check the authenticated process we will actually use, both on discovery
		// and on every turn. A separate PATH probe could identify a different binary.
		const info = await client.server.info({ signal: startup });
		requireSupportedRuntime(info?.version);
		return { client, close, exited: ended.signal };
	} catch (cause) {
		const failure = startup.aborted ? startup.reason : cause;
		await close();
		throw failure;
	} finally {
		output.close();
		child.stdout.resume();
	}
}

async function startService(
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
	retry: boolean,
) {
	try {
		return await openService(cwd, env, signal);
	} catch (cause) {
		signal?.throwIfAborted();
		if (!retry || startupRetryReason(cause) === undefined) throw cause;
		return openService(cwd, env, signal);
	}
}

export async function withService<T>(
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
	use: (client: OpenCodeClient) => Promise<T>,
	options: { retryStartup?: boolean } = {},
): Promise<T> {
	const service = await startService(
		cwd,
		env,
		signal,
		options.retryStartup === true,
	);
	const stop = () => {
		void service.close();
	};
	signal?.addEventListener("abort", stop, { once: true });
	try {
		signal?.throwIfAborted();
		return await use(service.client);
	} finally {
		signal?.removeEventListener("abort", stop);
		await service.close();
	}
}

function failed(failure: ProviderFailure): ResultChunk {
	return { type: "result", isError: true, errors: [failure.evidence], failure };
}

// Validate the source before any mutation. A fork can only be published once its
// own directory, ancestry and inbox have also been verified.
async function sessionMatchesDirectory(
	session: SessionInfo,
	cwd: string,
	expectedID?: string,
) {
	if (
		typeof session?.location?.directory !== "string" ||
		!session.location.directory
	)
		throw new Error(
			"OpenCode did not return the resumed session's working directory",
		);
	if (
		typeof session.id !== "string" ||
		!session.id ||
		(expectedID !== undefined && session.id !== expectedID)
	)
		throw new Error("OpenCode returned an unexpected session ID");
	const time = session.time;
	if (
		!time ||
		typeof time !== "object" ||
		Array.isArray(time) ||
		[time.busy, time.idle].some(
			(n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
		)
	)
		throw new Error("OpenCode returned invalid execution timestamps");
	if (
		time.busy !== undefined &&
		(time.idle === undefined || time.busy > time.idle)
	)
		throw new Error("OpenCode session has an unfinished execution");
	const requestedDirectory = await realpath(cwd);
	try {
		return (await realpath(session.location.directory)) === requestedDirectory;
	} catch (cause) {
		// Archon may already have removed the previous worktree.
		if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw cause;
	}
}

async function restoreSession(
	client: OpenCodeClient,
	cwd: string,
	sessionID: string,
	fork: boolean | undefined,
	signal: AbortSignal,
) {
	let source: SessionInfo;
	try {
		source = await client.session.get({ sessionID }, { signal });
	} catch (error) {
		if (isSessionNotFoundError(error) && error.sessionID === sessionID)
			return undefined;
		throw error;
	}
	if (!(await sessionMatchesDirectory(source, cwd, sessionID)))
		return undefined;
	// Ordinary resumes join the native queue. An explicit owner continuation
	// or a fork needs a clean boundary without another prompt ahead of it.
	if (fork === undefined) return source;
	const pending = await client.session.inbox.list({ sessionID }, { signal });
	if (!Array.isArray(pending) || pending.length !== 0)
		throw new Error("OpenCode session has pending input");
	if (!fork) return source;
	const branch = await client.session.fork({ sessionID }, { signal });
	if (!(await sessionMatchesDirectory(branch, cwd)))
		throw Error("OpenCode fork belongs to a different working directory");
	if (
		branch.id === sessionID ||
		branch.fork?.sessionID !== sessionID ||
		branch.fork.boundary?.type !== "through" ||
		typeof branch.fork.boundary.messageID !== "string" ||
		!branch.fork.boundary.messageID
	)
		throw new Error(
			"OpenCode did not confirm an independent fork of this session",
		);
	// Probed with 2.4.3 and 2.5.1 (integration/session-lifecycle.test.ts).
	// The fork notice is a queued synthetic steer. Leaving it there starts a
	// separate, unscoped model request ahead of the workflow's own prompt.
	const target = { sessionID: branch.id };
	const items = await client.session.inbox.list(target, { signal });
	const notice = items?.[0];
	if (
		!Array.isArray(items) ||
		items.length !== 1 ||
		notice?.type !== "synthetic" ||
		notice.sessionID !== branch.id ||
		notice.delivery !== "steer" ||
		notice.id !== `msg_fork_notice_${branch.id}`
	)
		throw new Error("OpenCode fork did not contain the expected fork notice");
	await client.session.inbox.cancel(
		{ ...target, inboxID: notice.id },
		{ signal },
	);
	const remaining = await client.session.inbox.list(target, { signal });
	if (
		!Array.isArray(remaining) ||
		remaining.length !== 0 ||
		(await messageState(client, branch.id, notice.id, signal)) !== "absent"
	)
		throw new Error("OpenCode could not clear the fork notice");
	return branch;
}

export async function* streamSession(
	client: OpenCodeClient,
	args: SessionArgs,
	agent?: string,
	metadata?: SessionPromptInput["metadata"],
	serviceExit?: AbortSignal,
	releaseOnAbort?: () => Promise<void>,
	bindSession?: Awaited<ReturnType<typeof prepareConfig>>["bindSession"],
): AsyncGenerator<MessageChunk> {
	const { cwd, options, resumeSessionId } = args;
	const ownTurnToken =
		typeof metadata?.archonTurn === "string" ? metadata.archonTurn : undefined;
	const stream = new AbortController();
	const signal = AbortSignal.any([
		stream.signal,
		...(options.abortSignal ? [options.abortSignal] : []),
		...(serviceExit ? [serviceExit] : []),
	]);
	let session: SessionInfo | undefined;
	let observed: ObservedTurn | undefined;
	let resumed: boolean | undefined;
	let submitting = false;
	let steering: Steering | undefined;
	let inputs: ReturnType<typeof turnInputs> | undefined;
	let withdrawal: ReturnType<Steering["withdraw"]> | undefined;
	function withdraw() {
		withdrawal ??= steering?.withdraw();
		return withdrawal;
	}
	let result: ResultChunk | undefined;
	let interruption: Promise<ProviderFailure | undefined> | undefined;
	function interrupt() {
		if (submitting && session && !serviceExit?.aborted) {
			interruption ??= client.session
				.interrupt(
					{ sessionID: session.id, resume: false },
					{ signal: AbortSignal.timeout(2_000) },
				)
				.then(() => undefined, failureFromError);
		}
	}
	function onAbort() {
		interrupt();
		// Release even when the consumer is paused at a yielded chunk. Cleanup below
		// awaits the same interruption and the caller awaits the same lease release.
		if (releaseOnAbort)
			void Promise.all([interruption, withdraw()])
				.finally(releaseOnAbort)
				.catch(() => {});
	}
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		signal.throwIfAborted();
		let validate: ReturnType<typeof compileOutputSchema> | undefined;
		if (options.outputFormat) {
			try {
				validate =
					args.validate ?? compileOutputSchema(options.outputFormat.schema);
			} catch (cause) {
				yield failed({
					class: "misconfigured",
					evidence: failureFromError(cause).evidence,
				});
				return;
			}
		}
		const effort =
			options.nodeConfig?.effort === undefined
				? options.assistantConfig?.modelReasoningEffort
				: options.nodeConfig.effort;
		const model =
			effort === undefined
				? args.model
				: await modelWithEffort(client, cwd, args.model, effort, signal);
		if (resumeSessionId !== undefined) {
			session = await restoreSession(
				client,
				cwd,
				resumeSessionId,
				options.forkSession ?? (args.beforePrompt ? false : undefined),
				signal,
			);
			if (session) resumed = true;
			else {
				// Protocol 6 owner continuations and forks require the requested
				// history. Let Archon decide whether this call can be retried cold.
				if (options.forkSession !== undefined || args.beforePrompt) {
					yield {
						...failed({
							class: "unknown",
							evidence:
								"OpenCode session was not found in the requested checkout.",
						}),
						sessionNotFound: true,
					};
					return;
				}
				resumed = false;
				yield {
					type: "warning",
					code: "opencode.resume_failed",
					message:
						"Could not resume OpenCode session. Starting fresh conversation.",
				};
			}
		}
		// An untitled session starts a separate native title-generation model request.
		session ??= await client.session.create(
			{ title: "Archon workflow", location: { directory: cwd }, model, agent },
			{ signal },
		);
		const sessionID = session.id;
		const resultFeedback = bindSession?.(sessionID);
		yield { type: "session", sessionId: sessionID };
		signal.throwIfAborted();
		if (resumed) {
			if (!agent && session.agent) {
				// A generated agent belongs to its previous turn. V2 orders agent.list
				// with its effective native default first, respecting operator config.
				const { data } = await client.agent.list(
					{ location: { directory: cwd } },
					{ signal },
				);
				const selected = data[0];
				if (!selected || selected.hidden || selected.mode === "subagent")
					throw new Error(
						"OpenCode could not select a default primary agent for the resumed turn",
					);
				agent = selected.id;
			}
			if (agent && session.agent !== agent)
				await client.session.switchAgent({ sessionID, agent }, { signal });
			if (
				session.model?.id !== model.id ||
				session.model.providerID !== model.providerID ||
				(session.model.variant ?? "default") !== (model.variant ?? "default")
			)
				await client.session.switchModel({ sessionID, model }, { signal });
		}
		const events = client.event.subscribe({ signal })[Symbol.asyncIterator]();
		// The SDK buffers subsequent events while prompt() obtains its durable inbox ID.
		// Without the connected marker a fast backend can finish before subscription.
		const first = await events.next();
		signal.throwIfAborted();
		if (first.done || first.value.type !== "server.connected")
			throw new Error("OpenCode event stream failed to connect");
		await args.beforePrompt?.();
		signal.throwIfAborted();
		submitting = true;
		const inbox = await client.session.prompt(
			{ sessionID, text: args.prompt, delivery: "queue", metadata },
			{ signal },
		);
		observed = new ObservedTurn(
			sessionID,
			inbox.id,
			validate,
			ownTurnToken,
			undefined,
			resultFeedback,
		);
		steering = new Steering(client, sessionID, metadata);
		inputs = turnInputs(events, options.turnMessages, sessionID, inbox.id);
		while (!observed.done) {
			const event = await inputs.next();
			signal.throwIfAborted();
			if (event.done) {
				yield* observed
					.close({
						class: "transient",
						evidence:
							"OpenCode event stream ended before the execution completed",
					})
					.flatMap(captureResult);
				break;
			}
			if (typeof event.value === "string") {
				const warning = await steering.send(event.value, signal);
				if (warning) yield warning;
				continue;
			}
			if (event.value.type === "permission.asked") {
				if (!observed.takePermission(event.value.data)) continue;
				const requestID = event.value.data.id;
				try {
					// A bare reject interrupts execution. With feedback OpenCode
					// refuses only the tool (permission.rejected).
					await client.permission.reply(
						{
							sessionID,
							requestID,
							decision: "reject",
							message:
								"Unattended workflows cannot approve this request. Continue without this action.",
						},
						{ signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) },
					);
				} catch (cause) {
					// Interrupting a pending read on 2.4.3 and 2.5.1 removes the
					// request before the buffered tool and execution events arrive.
					if (
						!isPermissionNotFoundError(cause) ||
						cause.requestID !== requestID
					)
						throw cause;
				}
				continue;
			}
			const chunks = observed.accept(event.value);
			const warning = steering.observe(event.value);
			if (warning) chunks.push(warning);
			if (!observed.done && observed.withdrawal) {
				// The queued prompt would otherwise sit in the inbox forever after
				// another prompt failed, and the caller would never settle. Cancelling
				// is not proof of withdrawal: another client can wake the session and
				// deliver the prompt between the failure and this cancel. Ask the
				// message store whether that exact inbox item became a message.
				try {
					await client.session.inbox.cancel(
						{ sessionID, inboxID: inbox.id },
						{ signal: AbortSignal.timeout(2_000) },
					);
				} catch {
					// Reconcile below; a failed cancel says nothing about delivery.
				}
				const outcome = await withdrawalOutcome(client, sessionID, inbox.id);
				const failure: ProviderFailure =
					outcome === "withdrawn"
						? observed.withdrawal
						: {
								class: "unknown",
								evidence:
									outcome === "delivered"
										? `OpenCode delivered this turn's prompt (inbox ${inbox.id}) before it could be withdrawn; it may already have run, so its work must not be retried blindly`
										: outcome === "queued"
											? `OpenCode could not cancel this turn's prompt (inbox ${inbox.id}); it is still queued and may run on a later request, so its work must not be retried blindly`
											: `OpenCode could not confirm that this turn's prompt (inbox ${inbox.id}) was withdrawn; it may already have run or may run on a later request, so its work must not be retried blindly`,
							};
				chunks.push(...observed.close(failure));
			}
			if (
				observed.done &&
				(event.value.type === "session.execution.succeeded" ||
					event.value.type === "session.execution.failed" ||
					event.value.type === "session.execution.interrupted")
			)
				submitting = false;
			yield* chunks.flatMap(captureResult);
		}
	} catch (cause) {
		const failure = failureFromError(cause);
		if (cause instanceof EffortConfigurationError)
			failure.class = "misconfigured";
		if (serviceExit?.aborted) failure.class = "transient";
		if (observed)
			yield* observed
				.close(failure, options.abortSignal?.aborted)
				.flatMap(captureResult);
		else if (!options.abortSignal?.aborted) result = failed(failure);
	} finally {
		signal.removeEventListener("abort", onAbort);
		stream.abort();
		interrupt();
		await Promise.all([interruption, withdraw(), inputs?.return(undefined)]);
	}

	if (withdrawal && !options.abortSignal?.aborted) yield* await withdrawal;
	const interruptFailure = await interruption;
	if (interruptFailure && !options.abortSignal?.aborted)
		yield {
			type: "warning",
			code: "opencode.interrupt_failed",
			message: interruptFailure.evidence,
		};
	if (result)
		yield {
			...result,
			...(session ? { sessionId: session.id } : {}),
			...(resumed !== undefined ? { resumed } : {}),
		};
	options.abortSignal?.throwIfAborted();

	function captureResult(chunk: MessageChunk): MessageChunk[] {
		if (chunk.type !== "result") return [chunk];
		result = chunk;
		return [];
	}
}

async function messageState(
	client: OpenCodeClient,
	sessionID: string,
	messageID: string,
	signal: AbortSignal,
): Promise<"delivered" | "absent" | "unknown"> {
	try {
		await client.session.message.get({ sessionID, messageID }, { signal });
		return "delivered";
	} catch (cause) {
		return isMessageNotFoundError(cause) &&
			cause.sessionID === sessionID &&
			cause.messageID === messageID
			? "absent"
			: "unknown";
	}
}

async function withdrawalOutcome(
	client: OpenCodeClient,
	sessionID: string,
	inboxID: string,
): Promise<"withdrawn" | "delivered" | "queued" | "unknown"> {
	// Read the inbox first, then the message store even when the item was still
	// queued. A delivery between the two reads must win: the inbox then looks empty
	// and only the message proves the prompt ran.
	let inboxState: "queued" | "gone" | "unknown";
	try {
		const inbox = await client.session.inbox.list(
			{ sessionID },
			{ signal: AbortSignal.timeout(2_000) },
		);
		inboxState = inbox.some((item) => item.id === inboxID) ? "queued" : "gone";
	} catch {
		inboxState = "unknown";
	}
	const message = await messageState(
		client,
		sessionID,
		inboxID,
		AbortSignal.timeout(2_000),
	);
	if (message !== "absent") return message;
	if (inboxState === "queued") return "queued";
	if (inboxState === "gone") return "withdrawn";
	return "unknown";
}

function scopeFailure(cause: unknown) {
	const failure = failureFromError(cause);
	// Configuration and inventory mismatches require an operator change.
	// Keep a more specific native error, e.g. authentication or transport.
	if (failure.class === "unknown") failure.class = "misconfigured";
	return failed(failure);
}

export async function* runSession(
	args: SessionArgs,
): AsyncGenerator<MessageChunk> {
	const { options, cwd, agent } = args;
	options.abortSignal?.throwIfAborted();
	let scope: Awaited<ReturnType<typeof prepareConfig>>;
	try {
		scope = await prepareConfig(
			options,
			agent ? [agent.key, agent.config] : undefined,
			process.env,
			args.mcp,
			args.validate,
		);
	} catch (cause) {
		options.abortSignal?.throwIfAborted();
		yield scopeFailure(cause);
		return;
	}
	let service: Awaited<ReturnType<typeof openService>> | undefined;
	let closing: Promise<void> | undefined;
	function release() {
		closing ??= (async () => {
			try {
				await service?.close();
			} finally {
				await scope.cleanup();
			}
		})();
		return closing;
	}
	try {
		try {
			service = await openService(cwd, scope.env, options.abortSignal);
		} catch (cause) {
			options.abortSignal?.throwIfAborted();
			const reason = startupRetryReason(cause);
			if (reason === undefined) throw cause;
			// Before the stdio address exists there has been no session or model work.
			yield {
				type: "warning",
				code: "opencode.service_start_retry",
				message: `${reason} before it published its address. Retrying startup once.`,
			};
			service = await openService(cwd, scope.env, options.abortSignal);
		}
		const signal = AbortSignal.any([
			service.exited,
			...(options.abortSignal ? [options.abortSignal] : []),
		]);
		signal.throwIfAborted();
		try {
			await scope.verifyScope(service.client, cwd, signal);
		} catch (cause) {
			signal.throwIfAborted();
			yield scopeFailure(cause);
			return;
		}
		yield* streamSession(
			service.client,
			args,
			scope.agent,
			scope.metadata,
			service.exited,
			release,
			scope.bindSession,
		);
	} finally {
		await release();
	}
}
