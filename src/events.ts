import {
	type MessageChunk,
	mergeTokenUsage,
	type ProviderFailure,
	type ProviderStopReason,
	type ResultChunk,
	truncateToolOutput,
} from "@archon/provider-contract";
import type {
	SessionInboxItem,
	SessionLogItem,
	SessionStepEnded,
	SessionStepFailed,
	SessionToolFailed,
	SessionToolSuccess,
	V2Event,
} from "@opencode/client";
import {
	ClientError,
	isAgentNotFoundError,
	isModelNotFoundError,
	isProviderNotFoundError,
	isProviderRequestError,
	isUnsupportedModelError,
} from "@opencode/client";
import Ajv, { type FormatDefinition, type ValidateFunction } from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { STRUCTURED_TOOL } from "./constants";

type Usage = Pick<ResultChunk, "tokens" | "tokensUnknown" | "cost">;

export function aggregateUsage(results: readonly Usage[]): Usage {
	const cost = results.reduce<number | undefined>(
		(sum, r) => (r.cost === undefined ? sum : (sum ?? 0) + r.cost),
		undefined,
	);
	const usage: Usage = cost === undefined ? {} : { cost };
	if (results.some((r) => r.tokensUnknown))
		return { ...usage, tokensUnknown: true };
	const measured = results.flatMap((r) => (r.tokens ? [r.tokens] : []));
	const tokens = mergeTokenUsage(measured);
	if (!tokens) return usage;
	if (
		measured.length === results.length &&
		measured.every((t) => t.total !== undefined)
	) {
		tokens.total = measured.reduce((sum, t) => sum + (t.total ?? 0), 0);
	}
	const tokenCosts = measured.flatMap((t) =>
		t.cost === undefined ? [] : [t.cost],
	);
	if (tokenCosts.length) tokens.cost = tokenCosts.reduce((a, b) => a + b);
	return { ...usage, tokens };
}

function stepUsage({
	tokens,
	cost,
}: SessionStepEnded["data"] | SessionStepFailed["data"]): Usage {
	if (!tokens) return cost === undefined ? {} : { cost };
	const { input, output, reasoning, cache } = tokens;
	const gross = input + cache.read + cache.write;
	return {
		...(cost === undefined ? {} : { cost }),
		tokens: {
			input: gross,
			output,
			cacheRead: cache.read,
			cacheWrite: cache.write,
			total: gross + output + reasoning,
			...(cost === undefined ? {} : { cost }),
		},
	};
}

const failureClasses = new Map<string, ProviderFailure["class"]>([
	["provider.auth", "auth"],
	["provider.rate-limit", "rate_limited"],
	["provider.chatgpt-limit", "quota_exhausted"],
	["provider.quota", "quota_exhausted"],
	["provider.free-limit", "quota_exhausted"],
	["provider.go-limit", "quota_exhausted"],
	["provider.budget-limit", "budget_exceeded"],
	["provider.model-budget-limit", "budget_exceeded"],
	["provider.no-route", "misconfigured"],
	["provider.invalid-request", "misconfigured"],
	["provider.unsupported-operation", "misconfigured"],
]);

function classifyError(error: object): ProviderFailure["class"] {
	if (
		isModelNotFoundError(error) ||
		isProviderNotFoundError(error) ||
		isUnsupportedModelError(error) ||
		isAgentNotFoundError(error)
	)
		return "misconfigured";
	if (isProviderRequestError(error)) {
		switch (error.reason) {
			case "authentication":
				return "auth";
			case "rate_limit":
				return "rate_limited";
			case "invalid_request":
				return "misconfigured";
			case "overloaded":
				return "overloaded";
		}
	}
	if ("type" in error && typeof error.type === "string") {
		const mapped = failureClasses.get(error.type);
		if (mapped) return mapped;
	}
	if ("status" in error) {
		switch (error.status) {
			case 401:
			case 403:
				return "auth";
			case 429:
				return "rate_limited";
			case 503:
			case 529:
				return "overloaded";
		}
	}
	// A native transport failure can carry a more specific HTTP decision.
	if (
		"type" in error &&
		(error.type === "provider.timeout" || error.type === "provider.transport")
	)
		return "transient";
	if (error instanceof ClientError && error.reason === "Transport")
		return "transient";
	return "unknown";
}

export function failureFromError(error: unknown): ProviderFailure {
	const obj = error !== null && typeof error === "object" ? error : {};
	let evidence =
		typeof error === "string" && error
			? error
			: "OpenCode did not report an error message";
	if ("type" in obj && typeof obj.type === "string" && obj.type)
		evidence = obj.type;
	if ("message" in obj && typeof obj.message === "string" && obj.message)
		evidence = obj.message;
	const failure: ProviderFailure = { class: classifyError(obj), evidence };
	if (
		"retryAfterMs" in obj &&
		typeof obj.retryAfterMs === "number" &&
		Number.isSafeInteger(obj.retryAfterMs) &&
		obj.retryAfterMs >= 0
	)
		failure.retryAfterMs = obj.retryAfterMs;
	return failure;
}

const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number) {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** RFC 3339 §5.6 `full-date`: four digits, and a day that exists in that month. */
function validDate(year: string, month: string, day: string) {
	const index = Number(month) - 1;
	const last = daysInMonth[index];
	if (last === undefined || Number(day) < 1) return false;
	return Number(day) <= (index === 1 && isLeapYear(Number(year)) ? 29 : last);
}

/**
 * Leap seconds the IERS has announced, by the UTC date they end (the last was
 * 2016-12-31). RFC 3339 §5.7 allows a leap second only where one actually occurs, and
 * a new insertion has to be added here.
 */
const leapSecondDates = new Set([
	"1972-06-30",
	"1972-12-31",
	"1973-12-31",
	"1974-12-31",
	"1975-12-31",
	"1976-12-31",
	"1977-12-31",
	"1978-12-31",
	"1979-12-31",
	"1981-06-30",
	"1982-06-30",
	"1983-06-30",
	"1985-06-30",
	"1987-12-31",
	"1989-12-31",
	"1990-12-31",
	"1992-06-30",
	"1993-06-30",
	"1994-06-30",
	"1995-12-31",
	"1997-06-30",
	"1998-12-31",
	"2005-12-31",
	"2008-12-31",
	"2012-06-30",
	"2015-06-30",
	"2016-12-31",
]);

function utcDay(date: Date) {
	return [
		String(date.getUTCFullYear()).padStart(4, "0"),
		String(date.getUTCMonth() + 1).padStart(2, "0"),
		String(date.getUTCDate()).padStart(2, "0"),
	].join("-");
}

/** Whole UTC seconds of a stated wall clock, with the offset applied. */
function utcSeconds(
	year: string,
	month: string,
	day: string,
	hour: string,
	minute: string,
	second: number,
	sign: string | undefined,
	offsetHour: string | undefined,
	offsetMinute: string | undefined,
) {
	const date = new Date(0);
	date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
	date.setUTCHours(Number(hour), Number(minute), second, 0);
	const offset =
		(sign === "-" ? -1 : 1) *
		(Number(offsetHour ?? "0") * 60 + Number(offsetMinute ?? "0"));
	return date.getTime() / 1000 - offset * 60;
}

/** A leap second is valid only at 23:59:60 UTC on a date the IERS announced (§5.7). */
function leapSecondValid(
	year: string,
	month: string,
	day: string,
	hour: string,
	minute: string,
	sign: string | undefined,
	offsetHour: string | undefined,
	offsetMinute: string | undefined,
) {
	const before = new Date(
		utcSeconds(
			year,
			month,
			day,
			hour,
			minute,
			59,
			sign,
			offsetHour,
			offsetMinute,
		) * 1000,
	);
	return (
		before.getUTCHours() === 23 &&
		before.getUTCMinutes() === 59 &&
		leapSecondDates.has(utcDay(before))
	);
}

const dateTimePattern =
	/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const timePattern =
	/^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function isDateTime(value: string) {
	const match = dateTimePattern.exec(value);
	if (match === null) return false;
	const [
		,
		year,
		month,
		day,
		hour,
		minute,
		second,
		,
		sign,
		offsetHour,
		offsetMinute,
	] = match;
	if (!validDate(year, month, day)) return false;
	if (Number(hour) > 23 || Number(minute) > 59) return false;
	if (
		offsetHour !== undefined &&
		(Number(offsetHour) > 23 || Number(offsetMinute) > 59)
	)
		return false;
	if (Number(second) <= 59) return true;
	return (
		second === "60" &&
		leapSecondValid(
			year,
			month,
			day,
			hour,
			minute,
			sign,
			offsetHour,
			offsetMinute,
		)
	);
}

/** A `time` has no date to anchor a leap second, so it cannot carry one. */
function isTime(value: string) {
	const match = timePattern.exec(value);
	if (match === null) return false;
	const [, hour, minute, second, , , offsetHour, offsetMinute] = match;
	if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59)
		return false;
	return (
		offsetHour === undefined ||
		(Number(offsetHour) <= 23 && Number(offsetMinute) <= 59)
	);
}

// JSON Schema §7.3.5 (2020-12) and draft-07 define `uuid` as a bare UUID; the URN
// form is a different identifier and is not this format.
const uuidPattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Register a format this package validates itself. */
function registerStrictFormat(
	validator: InstanceType<typeof Ajv>,
	name: string,
	validate: (value: string) => boolean,
) {
	const format: FormatDefinition<string> = { type: "string", validate };
	validator.addFormat(name, format);
}

export function compileOutputSchema(
	schema: Record<string, unknown>,
): ValidateFunction {
	if (schema.$async)
		throw new Error("Asynchronous result schemas are unsupported");
	const dialect = schema.$schema;
	const SchemaValidator =
		dialect === "https://json-schema.org/draft/2020-12/schema"
			? Ajv2020
			: dialect === "https://json-schema.org/draft/2019-09/schema"
				? Ajv2019
				: Ajv;
	const validator = new SchemaValidator({
		strictTypes: false,
		strictTuples: false,
		logger: false,
	});
	// Archon schemas constrain strings with `format`; without ajv-formats the strict
	// validator cannot compile them at all ("unknown format"). Unknown formats still
	// fail compilation on purpose: a schema this process cannot enforce must not run.
	// The optional bound keywords (`formatMinimum`, `formatMaximum` and the exclusive
	// forms) are not supported: a schema that asks for one must fail here, before
	// inference, rather than run with a constraint this package cannot honour.
	addFormats(validator, { keywords: false });
	// ajv-formats is looser than the specs these schemas name: its `date-time` accepts
	// an offset without the colon (`+08`, `+0800`) where RFC 3339 §5.6 requires
	// `±hh:mm`, and its `uuid` accepts a `urn:uuid:` prefix where JSON Schema §7.3.5
	// defines a bare UUID. Dates and times are validated here; only the comparator is
	// taken from the library so `formatMinimum`/`formatMaximum` keep working.
	registerStrictFormat(validator, "date-time", isDateTime);
	registerStrictFormat(validator, "time", isTime);
	validator.addFormat("uuid", uuidPattern);
	return validator.compile(schema);
}

type Tool = {
	id: string;
	name: string;
	announced: boolean;
	closed: boolean;
	input?: Extract<MessageChunk, { type: "tool_call" }>["rawInput"];
};

function announce(tool: Tool): MessageChunk[] {
	if (tool.announced) return [];
	tool.announced = true;
	return [
		{
			type: "tool_call",
			toolCallId: tool.id,
			name: tool.name,
			...(tool.input === undefined ? {} : { rawInput: tool.input }),
		},
	];
}

function closeTool(
	tool: Tool,
	status: Extract<MessageChunk, { type: "tool_call_update" }>["status"],
	output?: string,
	exitCode?: number,
): MessageChunk[] {
	if (tool.closed) return [];
	tool.closed = true;
	return [
		...announce(tool),
		{
			type: "tool_call_update",
			toolCallId: tool.id,
			status,
			...(output === undefined ? {} : truncateToolOutput(output)),
			...(exitCode === undefined ? {} : { exitCode }),
		},
	];
}

type Block = Extract<
	MessageChunk,
	{ type: "agent_message_chunk" | "agent_thought_chunk" }
>;
type Step = {
	usage: Usage;
	tools: Map<string, Tool>;
	pending: Map<string, Block>;
};

const SUBAGENT_TOOL_NAMES = new Set(["subagent", "task"]);

function childSessionID(input: unknown): string | undefined {
	if (input === null || typeof input !== "object") return undefined;
	const sessionID = (input as Record<string, unknown>).sessionID;
	return typeof sessionID === "string" && sessionID ? sessionID : undefined;
}

function shellJobID(metadata: unknown): string | undefined {
	if (metadata === null || typeof metadata !== "object") return undefined;
	const record = metadata as Record<string, unknown>;
	for (const key of ["shellID", "jobID"]) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

// A backgrounded Code Mode execute call returns metadata.jobID, and the job's
// completion report names the same ID under metadata.source "codemode".
function codeModeJobID(metadata: unknown): string | undefined {
	if (metadata === null || typeof metadata !== "object") return undefined;
	const value = (metadata as Record<string, unknown>).jobID;
	return typeof value === "string" && value ? value : undefined;
}

function shellCreated(data: unknown):
	| {
			id: string;
			sessionID: string;
			callID?: string;
	  }
	| undefined {
	if (data === null || typeof data !== "object") return undefined;
	const info = (data as Record<string, unknown>).info;
	if (info === null || typeof info !== "object") return undefined;
	const record = info as Record<string, unknown>;
	const metadata = record.metadata;
	if (metadata === null || typeof metadata !== "object") return undefined;
	const meta = metadata as Record<string, unknown>;
	if (typeof record.id !== "string" || typeof meta.sessionID !== "string")
		return undefined;
	return {
		id: record.id,
		sessionID: meta.sessionID,
		callID: typeof meta.callID === "string" ? meta.callID : undefined,
	};
}

// Another client can only send a user prompt. OpenCode-authored synthetics are
// accepted only when they report a child session or a background job (shell or
// Code Mode) this turn actually started.
function inboxItemInfo(
	item: SessionInboxItem,
	ownTurnToken: string | undefined,
): {
	type: SessionInboxItem["type"];
	own: boolean;
	childID?: string;
	shellID?: string;
	jobID?: string;
} {
	if (item.type === "user") {
		const metadata = item.payload.metadata;
		const own =
			ownTurnToken !== undefined &&
			metadata !== null &&
			typeof metadata === "object" &&
			metadata.archonTurn === ownTurnToken;
		return { type: item.type, own };
	}
	if (item.type === "synthetic") {
		const metadata =
			item.payload.metadata !== null &&
			typeof item.payload.metadata === "object"
				? (item.payload.metadata as Record<string, unknown>)
				: undefined;
		const childID =
			metadata?.source === "subagent" && typeof metadata.childID === "string"
				? metadata.childID
				: undefined;
		const shellID =
			metadata?.source === "shell" ? shellJobID(metadata) : undefined;
		const jobID =
			metadata?.source === "codemode" ? codeModeJobID(metadata) : undefined;
		return { type: item.type, own: false, childID, shellID, jobID };
	}
	return { type: item.type, own: false };
}

export class ObservedTurn {
	private readonly steps = new Map<string, Step>();
	private readonly toolIds = new Set<string>();
	private readonly seenEvents = new Set<string>();
	private readonly childSessions = new Set<string>();
	private readonly backgroundShells = new Set<string>();
	private readonly backgroundJobs = new Set<string>();
	private readonly operatorShells = new Set<string>();
	private readonly toolCallIDs = new Set<string>();
	private readonly inboxItems = new Map<
		string,
		ReturnType<typeof inboxItemInfo>
	>();
	private readonly text: string[] = [];
	private readonly validate?: ValidateFunction;
	private submitted = false;
	private delivered = false;
	private withdrawalFailure?: ProviderFailure;
	private structured?: Tool["input"];
	private model?: string;
	private stopReason?: ProviderStopReason;
	done = false;

	constructor(
		private readonly sessionId: string,
		private readonly inboxId: string,
		schema?: Record<string, unknown> | ValidateFunction,
		private readonly ownTurnToken?: string,
	) {
		if (schema)
			this.validate =
				typeof schema === "function" ? schema : compileOutputSchema(schema);
	}

	accept(event: V2Event | SessionLogItem): MessageChunk[] {
		if (
			this.done ||
			!("data" in event) ||
			event.data === null ||
			typeof event.data !== "object"
		)
			return [];
		const data = event.data;
		// The operator's own shell emits session.shell.started with its exact ID.
		// It never becomes workflow input, even while the turn has execute open.
		if (event.type === "session.shell.started") {
			const shellID = event.data.shell?.id;
			if (typeof shellID === "string" && shellID) {
				this.operatorShells.add(shellID);
				this.backgroundShells.delete(shellID);
			}
			return [];
		}
		// A background shell reports its result through a synthetic item. The shell
		// itself is announced before it runs, and only a shell announced after this
		// turn's prompt can contribute to it.
		if (event.type === "shell.created") {
			const shell = shellCreated(data);
			if (
				shell &&
				shell.sessionID === this.sessionId &&
				this.delivered &&
				!this.operatorShells.has(shell.id)
			) {
				if (shell.callID !== undefined) {
					if (this.toolCallIDs.has(shell.callID))
						this.backgroundShells.add(shell.id);
				} else if (this.hasOpenTool("execute")) {
					// 2.3 names only the session. A Code Mode shell is announced while
					// its execute call is still open; nothing else can be attributed.
					this.backgroundShells.add(shell.id);
				}
			}
			return [];
		}
		// A subagent reports back through a synthetic item that names its child
		// session. Remember children this turn started so the report is attributable.
		if (event.type === "session.created" || event.type === "session.forked") {
			if (
				"parentID" in data &&
				data.parentID === this.sessionId &&
				"sessionID" in data
			)
				this.childSessions.add(String(data.sessionID));
		}
		if (!("sessionID" in data) || data.sessionID !== this.sessionId) return [];
		// Durable events may be replayed. Live token deltas never reach Archon's whole-block stream.
		if ("durable" in event) {
			if (this.seenEvents.has(event.id)) return [];
			this.seenEvents.add(event.id);
		}
		switch (event.type) {
			case "session.inbox.enqueued": {
				const { inboxID, item } = event.data;
				if (inboxID === this.inboxId) this.submitted = true;
				else
					this.inboxItems.set(inboxID, inboxItemInfo(item, this.ownTurnToken));
				return [];
			}
			case "session.execution.started":
				return [];
			case "session.inbox.delivered": {
				const { inboxID } = event.data;
				if (inboxID === this.inboxId) {
					this.delivered = true;
					return [];
				}
				if (!this.delivered) return [];
				const item = this.inboxItems.get(inboxID);
				// Accept only a prompt this turn tagged itself or a report from a child
				// session this turn started. An untagged synthetic, a compaction or a
				// prompt from another client invalidates the turn.
				if (item?.own) return [];
				if (item?.childID && this.childSessions.has(item.childID)) return [];
				if (
					item?.shellID &&
					this.backgroundShells.has(item.shellID) &&
					!this.operatorShells.has(item.shellID)
				)
					return [];
				// A backgrounded Code Mode execute call returns its job ID; the job's
				// completion report names that ID. Only this turn's execute call can
				// contribute an attributable job.
				if (item?.jobID && this.backgroundJobs.has(item.jobID)) return [];
				const origin = !item
					? "unrecorded"
					: item.childID
						? "unverified child report"
						: item.shellID && this.operatorShells.has(item.shellID)
							? "operator shell"
							: item.shellID || item.jobID
								? "unverified background job"
								: item.type === "user"
									? "another client"
									: "unattributed";
				return this.close({
					class: "unknown",
					evidence: item
						? `OpenCode delivered another inbox item during this turn (inbox ${inboxID}, type: ${item.type}, origin: ${origin})`
						: `OpenCode delivered another inbox item during this turn (inbox ${inboxID}, origin: ${origin})`,
				});
			}
			case "session.inbox.cancelled":
				return event.data.inboxID === this.inboxId
					? this.close(
							{
								class: "unknown",
								evidence: "OpenCode cancelled the submitted inbox item",
							},
							true,
						)
					: [];
			case "session.execution.failed": {
				if (this.delivered)
					return this.close(failureFromError(event.data.error));
				// A failure before this turn's prompt was delivered cannot be its
				// result: another prompt's execution failed while this one waited in
				// the inbox, which leaves OpenCode idle with the prompt still queued.
				if (!this.submitted) return [];
				this.withdraw(
					`OpenCode failed another prompt before this turn ran (${failureFromError(event.data.error).evidence})`,
				);
				return [];
			}
			case "session.execution.interrupted": {
				if (this.delivered)
					return this.close(
						{
							class: event.data.reason === "shutdown" ? "transient" : "unknown",
							evidence: `OpenCode execution interrupted (${event.data.reason})`,
						},
						event.data.reason === "user",
					);
				if (!this.submitted) return [];
				this.withdraw(
					"OpenCode interrupted another execution before this turn ran",
				);
				return [];
			}
		}
		if (!this.delivered) return [];
		if (event.type === "session.execution.succeeded") return this.finish();
		if (event.type === "permission.asked") {
			if (event.data.source && !this.steps.has(event.data.source.messageID))
				return [];
			return this.close({
				class: "misconfigured",
				evidence:
					"OpenCode requested permission for " +
					event.data.action +
					". An unattended workflow cannot answer this permission prompt.",
			});
		}
		if (event.type === "session.step.started") {
			const { assistantMessageID, model } = event.data;
			this.model = model.id;
			this.stopReason = undefined;
			if (!this.steps.has(assistantMessageID))
				this.steps.set(assistantMessageID, {
					usage: {},
					tools: new Map(),
					pending: new Map(),
				});
			return [];
		}
		if (!("assistantMessageID" in event.data)) return [];
		const step = this.steps.get(event.data.assistantMessageID);
		if (!step) return [];
		switch (event.type) {
			case "session.step.ended":
			case "session.step.failed": {
				const { finish } = event.data;
				step.usage = stepUsage(event.data);
				this.stopReason =
					finish === "stop"
						? "end_turn"
						: finish === "length"
							? "max_tokens"
							: finish === "content-filter"
								? "refusal"
								: undefined;
				return [];
			}
			case "session.text.delta":
			case "session.reasoning.delta": {
				const type =
					event.type === "session.text.delta"
						? "agent_message_chunk"
						: "agent_thought_chunk";
				const key = type + event.data.ordinal;
				if (event.data.delta) {
					const existing = step.pending.get(key);
					if (existing) existing.text += event.data.delta;
					else step.pending.set(key, { type, text: event.data.delta });
				}
				return [];
			}
			case "session.text.ended":
			case "session.reasoning.ended": {
				const type =
					event.type === "session.text.ended"
						? "agent_message_chunk"
						: "agent_thought_chunk";
				step.pending.delete(type + event.data.ordinal);
				if (!event.data.text) return [];
				if (type === "agent_message_chunk") this.text.push(event.data.text);
				return [{ type, text: event.data.text }];
			}
			case "session.tool.input.started": {
				const { id, name } = event.data;
				this.toolCallIDs.add(id);
				if (!step.tools.has(id)) {
					// Model providers may restart their tool-call numbering at each step.
					let unique = id;
					while (!unique || this.toolIds.has(unique))
						unique = `${event.data.assistantMessageID}:${unique}`;
					this.toolIds.add(unique);
					step.tools.set(id, {
						id: unique,
						name,
						announced: false,
						closed: false,
					});
				}
				return [];
			}
			case "session.tool.called": {
				const tool = step.tools.get(event.data.id);
				if (!tool) return this.missingTool();
				tool.input = event.data.input;
				return announce(tool);
			}
			case "session.tool.success":
			case "session.tool.failed":
				return this.settleTool(step, event);
			default:
				return [];
		}
	}

	private hasOpenTool(name: string): boolean {
		for (const step of this.steps.values())
			for (const tool of step.tools.values())
				if (!tool.closed && tool.name === name) return true;
		return false;
	}

	private missingTool(): MessageChunk[] {
		return this.close({
			class: "transient",
			evidence: "OpenCode reported a tool without its input-start event",
		});
	}

	private settleTool(
		step: Step,
		event: SessionToolSuccess | SessionToolFailed,
	): MessageChunk[] {
		const tool = step.tools.get(event.data.id);
		if (!tool) return this.missingTool();
		if (tool.closed) return [];
		const content = event.data.content
			?.map((c) => (c.type === "text" ? c.text : (c.name ?? c.mime)))
			.join("\n");
		const exit = event.data.metadata?.exit;
		const exitCode =
			typeof exit === "number" && Number.isSafeInteger(exit) ? exit : undefined;
		if (event.type === "session.tool.failed") {
			const output = [event.data.error.message, content]
				.filter(Boolean)
				.join("\n");
			return closeTool(
				tool,
				event.data.error.type === "aborted" ? "cancelled" : "failed",
				output,
				exitCode,
			);
		}
		// A resumed parent reuses an existing child by session ID instead of creating
		// or forking one. Only a successful call confirms that the child is live for
		// this turn; a rejected follow-up must not attribute a delayed old report.
		if (
			event.type === "session.tool.success" &&
			SUBAGENT_TOOL_NAMES.has(tool.name)
		) {
			const childID = childSessionID(event.data.metadata);
			if (childID) this.childSessions.add(childID);
		}
		// A background shell job reports its result into the same session. A shell
		// that timed out in the foreground moves to the background too, so the
		// running status (not the requested input) marks a job that will report.
		if (event.type === "session.tool.success" && tool.name === "shell") {
			const status = event.data.metadata?.status;
			const shellID = shellJobID(event.data.metadata);
			if (status === "running" && shellID && !this.operatorShells.has(shellID))
				this.backgroundShells.add(shellID);
		}
		// A backgrounded Code Mode execute call returns its job ID at once, and the
		// job's completion is delivered later as a synthetic item naming that ID.
		// Both the explicit background option and the timeout move share this
		// success shape, so the returned ID — not the requested input — marks the
		// job that will report.
		if (event.type === "session.tool.success" && tool.name === "execute") {
			const jobID = codeModeJobID(event.data.metadata);
			if (jobID) this.backgroundJobs.add(jobID);
		}
		// A retry accepted mid-turn must not replace the result Archon already has.
		if (
			this.validate &&
			tool.name === STRUCTURED_TOOL &&
			this.structured === undefined
		)
			this.structured = tool.input;
		return closeTool(tool, "completed", content, exitCode);
	}

	/** Set once a failure left this turn's prompt queued and must be withdrawn. */
	get withdrawal(): ProviderFailure | undefined {
		return this.done ? undefined : this.withdrawalFailure;
	}

	private withdraw(reason: string): void {
		this.withdrawalFailure ??= {
			class: "unknown",
			evidence: `${reason}; withdrawing this turn's queued prompt`,
		};
	}

	close(failure: ProviderFailure, cancelled = false): MessageChunk[] {
		if (cancelled) this.stopReason = "cancelled";
		return this.finish(failure);
	}

	private finish(failure?: ProviderFailure): MessageChunk[] {
		if (this.done) return [];
		this.done = true;
		const chunks: MessageChunk[] = [];
		for (const step of this.steps.values()) {
			// A transport failure may prevent the final block snapshot from arriving.
			for (const block of step.pending.values()) {
				if (block.type === "agent_message_chunk") this.text.push(block.text);
				chunks.push(block);
			}
			for (const tool of step.tools.values()) {
				if (!tool.closed) {
					chunks.push(...closeTool(tool, "cancelled"));
					failure ??= {
						class: "transient",
						evidence: "OpenCode ended with an unfinished tool call",
					};
				}
			}
		}
		if (!failure && this.validate) {
			let valid = false;
			let thrown: unknown;
			try {
				valid = this.structured !== undefined && this.validate(this.structured);
			} catch (cause) {
				// A validator that throws must not leave the turn without a result.
				thrown = cause;
			}
			if (thrown !== undefined) {
				// The validator never reached a verdict, so the output is not known to
				// be invalid; an unexpected exception must not trigger the model retry
				// policy that schema_unmet selects.
				failure = {
					class: "unknown",
					evidence: `OpenCode submitted a result that could not be validated (${thrown instanceof Error ? thrown.message : String(thrown)})`,
				};
			} else if (!valid) {
				failure = {
					class: "schema_unmet",
					evidence:
						this.structured === undefined
							? "OpenCode completed without submitting a structured result"
							: "OpenCode submitted a result that did not match the requested schema",
				};
			}
		}
		const result: ResultChunk = {
			type: "result",
			sessionId: this.sessionId,
			...aggregateUsage(Array.from(this.steps.values(), (step) => step.usage)),
		};
		if (this.text.length) result.text = this.text.join("");
		if (this.model) result.resolvedModel = { id: this.model };
		if (this.stopReason) result.stopReason = this.stopReason;
		if (failure) {
			result.failure = failure;
			result.isError = true;
			result.errors = [failure.evidence];
		} else if (this.validate) {
			result.structuredOutput = this.structured;
		}
		chunks.push(result);
		return chunks;
	}
}
