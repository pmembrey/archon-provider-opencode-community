// Parent-side bounds for the subprocess fixtures. The child's own turn deadline
// cannot cover startup or shutdown, and a fixture that keeps a timer open after
// writing its result would otherwise hold the test process forever.

export const CHILD_GRACE_MS = 1_000;

export function childTimeout(label: string, timeoutMs: number): Error {
	return new Error(`${label} did not finish within ${timeoutMs} ms`);
}

async function exitedWithin(
	child: Bun.Subprocess,
	timeoutMs: number,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			child.exited.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Terminate an owned child, escalating after a short grace period. */
export async function terminate(child: Bun.Subprocess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {
		// The child may have exited between the check and the signal.
	}
	if (await exitedWithin(child, CHILD_GRACE_MS)) return;
	try {
		child.kill("SIGKILL");
	} catch {
		// Already gone.
	}
	await exitedWithin(child, CHILD_GRACE_MS);
}

/**
 * Wait for the child to exit, terminating it and reporting the label when the
 * parent deadline expires. The caller decides what the exit code means.
 */
export async function waitForExit(
	child: Bun.Subprocess,
	label: string,
	timeoutMs: number,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	try {
		const outcome = await Promise.race([
			child.exited.then(
				() => "exit" as const,
				() => "exit" as const,
			),
			timeout,
		]);
		if (outcome === "timeout") {
			await terminate(child);
			throw childTimeout(label, timeoutMs);
		}
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Wait for the child to exit and for its stderr pipe to reach EOF under one
 * deadline. A descendant can inherit the pipe and hold it open after the child
 * exits, so draining needs the same bound as the exit.
 */
export async function waitForExitAndDrain(
	child: Bun.Subprocess,
	stderr: ReadableStream<Uint8Array>,
	label: string,
	timeoutMs: number,
): Promise<string> {
	const reader = stderr.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let stderrDone = false;
	const drained = (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				text += decoder.decode(value, { stream: true });
			}
		} catch {
			// The pipe was closed by termination.
		} finally {
			stderrDone = true;
		}
		return text;
	})();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	try {
		const outcome = await Promise.race([
			Promise.all([
				child.exited.then(
					() => true,
					() => true,
				),
				drained,
			]),
			timeout,
		]);
		if (outcome === "timeout") {
			// Capture what actually stalled before terminating the child: a clean
			// SIGTERM exit must not be reported as the original timeout.
			const exitBefore = child.exitCode;
			const signalBefore = child.signalCode;
			const stderrFinished = stderrDone;
			await terminate(child);
			await reader.cancel().catch(() => undefined);
			const stderrText = (await drained.catch(() => text)).trim();
			const ended =
				exitBefore !== null
					? `exited ${exitBefore}`
					: signalBefore !== null
						? `exited from ${signalBefore}`
						: undefined;
			if (ended !== undefined && !stderrFinished)
				throw new Error(
					`${label} ${ended} but its stderr pipe did not close within ${timeoutMs} ms${stderrText ? `: ${stderrText}` : ""}`,
				);
			if (ended === undefined && stderrFinished)
				throw new Error(
					`${label} did not exit within ${timeoutMs} ms after its stderr closed`,
				);
			if (ended === undefined)
				throw new Error(
					`${label} did not exit and its stderr pipe stayed open within ${timeoutMs} ms`,
				);
			throw childTimeout(label, timeoutMs);
		}
		return outcome[1];
	} finally {
		if (timer) clearTimeout(timer);
	}
}
