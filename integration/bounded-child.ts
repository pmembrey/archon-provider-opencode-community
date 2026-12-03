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
