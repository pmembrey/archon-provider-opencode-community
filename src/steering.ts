import { randomBytes } from "node:crypto";
import {
	type MessageChunk,
	TURN_MESSAGE_REFUSED_WARNING_CODE,
} from "@archon/provider-contract";
import type {
	OpenCodeClient,
	SessionPromptInput,
	V2Event,
} from "@opencode/client";
import { failureFromError } from "./events";

function refused(message: string): Extract<MessageChunk, { type: "warning" }> {
	return { type: "warning", code: TURN_MESSAGE_REFUSED_WARNING_CODE, message };
}

type Arrival =
	| { event: IteratorResult<V2Event> }
	| { text: IteratorResult<string> }
	| { error: unknown };

// Start only after delivery of our initial prompt. Keep one read in flight
// from each source and process arrivals in order. Repeated Promise.race on
// an idle message queue would retain a handler for every streamed token.
export async function* turnInputs(
	events: AsyncIterator<V2Event>,
	texts: AsyncIterable<string> | undefined,
	sessionID: string,
	inboxID: string,
): AsyncGenerator<V2Event | string> {
	let source: AsyncIterator<string> | undefined;
	const queue: Arrival[] = [];
	let wake: (() => void) | undefined;
	function push(item: Arrival) {
		queue.push(item);
		wake?.();
	}
	function readEvent() {
		void events.next().then(
			(event) => push({ event }),
			(error) => push({ error }),
		);
	}
	function readText() {
		void source?.next().then(
			(text) => push({ text }),
			(error) => push({ error }),
		);
	}
	try {
		readEvent();
		for (;;) {
			if (!queue.length)
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			wake = undefined;
			const item = queue.shift();
			if (!item) continue;
			if ("error" in item) throw item.error;
			if ("text" in item) {
				if (item.text.done) continue;
				yield item.text.value;
				readText();
				continue;
			}
			if (item.event.done) return;
			const event = item.event.value;
			yield event;
			readEvent();
			if (
				texts &&
				!source &&
				event.type === "session.inbox.delivered" &&
				event.data.sessionID === sessionID &&
				event.data.inboxID === inboxID
			) {
				source = texts[Symbol.asyncIterator]();
				readText();
			}
		}
	} finally {
		// Archon's queue closes after the result. Never wait for its outstanding
		// read here, or the result and queue closure would wait on one another.
		void source?.return?.().catch(() => {});
	}
}

export class Steering {
	private readonly pending = new Set<string>();
	constructor(
		private readonly client: OpenCodeClient,
		private readonly sessionID: string,
		private readonly metadata: SessionPromptInput["metadata"],
	) {}
	async send(text: string, signal: AbortSignal) {
		// Both 2.4.3 and 2.5.1 start a separate execution on a late steer by
		// default. resume:false lets only the running execution consume it.
		// Supply an ID so cancellation can withdraw even an unacknowledged write.
		const id = `msg_${randomBytes(13).toString("hex")}`;
		this.pending.add(id);
		try {
			const queued = await this.client.session.prompt(
				{
					id,
					sessionID: this.sessionID,
					text,
					delivery: "steer",
					resume: false,
					metadata: { ...this.metadata, archonSteer: true },
				},
				{ signal },
			);
			if (queued.id !== id || queued.sessionID !== this.sessionID)
				throw new Error("OpenCode returned an unexpected steering message ID");
		} catch (error) {
			signal.throwIfAborted();
			this.pending.delete(id);
			await this.cancel(id);
			return refused(failureFromError(error).evidence);
		}
	}
	observe(event: V2Event) {
		if (
			(event.type === "session.inbox.delivered" ||
				event.type === "session.inbox.cancelled") &&
			event.data.sessionID === this.sessionID &&
			this.pending.delete(event.data.inboxID) &&
			event.type === "session.inbox.cancelled"
		)
			return refused(
				"OpenCode cancelled the engine's message before delivery.",
			);
	}
	private async cancel(inboxID: string) {
		try {
			await this.client.session.inbox.cancel(
				{ sessionID: this.sessionID, inboxID },
				{ signal: AbortSignal.timeout(2000) },
			);
			return refused(
				"OpenCode ended the turn before delivering the engine's message.",
			);
		} catch {
			return refused(
				"OpenCode could not confirm withdrawal of an undelivered engine message.",
			);
		}
	}
	async withdraw() {
		return Promise.all(Array.from(this.pending, (id) => this.cancel(id)));
	}
}
