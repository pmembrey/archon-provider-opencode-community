import { expect, test } from "bun:test";
import {
	childTimeout,
	terminate,
	waitForExit,
	waitForExitAndDrain,
} from "./bounded-child";

function child(source: string) {
	return Bun.spawn([process.execPath, "-e", source], {
		stdout: "ignore",
		stderr: "pipe",
	});
}

test("a normal child exits within the parent deadline", async () => {
	const proc = child("process.exit(0)");
	await waitForExit(proc, "normal fixture", 10_000);
	expect(proc.exitCode).toBe(0);
});

test("a nonzero exit keeps its status and diagnostic", async () => {
	const proc = child("console.error('fixture failure'); process.exit(3)");
	await waitForExit(proc, "failing fixture", 10_000);
	expect(proc.exitCode).toBe(3);
	expect(await new Response(proc.stderr).text()).toContain("fixture failure");
});

test("a child that stays alive after its result is reaped", async () => {
	const proc = child("console.log('result'); setInterval(() => {}, 1000)");
	const started = performance.now();
	await expect(waitForExit(proc, "stuck fixture", 300)).rejects.toThrow(
		"stuck fixture did not finish within 300 ms",
	);
	expect(performance.now() - started).toBeLessThan(5_000);
	expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
});

test("terminating an already exited child is a no-op", async () => {
	const proc = child("process.exit(0)");
	await waitForExit(proc, "normal fixture", 10_000);
	await terminate(proc);
	expect(proc.exitCode).toBe(0);
});

test("the timeout message names the fixture", () => {
	expect(childTimeout("V1 provider", 45_000).message).toBe(
		"V1 provider did not finish within 45000 ms",
	);
});

test("stderr is drained under the exit deadline", async () => {
	const proc = child("console.error('fixture diagnostic'); process.exit(4)");
	const stderr = await waitForExitAndDrain(
		proc,
		proc.stderr,
		"drain fixture",
		10_000,
	);
	expect(proc.exitCode).toBe(4);
	expect(stderr).toContain("fixture diagnostic");
});

test("a descendant holding stderr cannot outlive the deadline", async () => {
	const proc = child(`
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
  stdio: ["ignore", "ignore", "inherit"],
});
process.exit(0);
`);
	const started = performance.now();
	await expect(
		waitForExitAndDrain(proc, proc.stderr, "pipe holder", 300),
	).rejects.toThrow(/pipe holder exited 0 but its stderr pipe did not close/);
	expect(performance.now() - started).toBeLessThan(1_200);
	expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
});

test("a pipe timeout keeps a known exit status and diagnostic", async () => {
	const proc = child(`
console.error("fixture diagnostic");
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
  stdio: ["ignore", "ignore", "inherit"],
});
process.exit(4);
`);
	await expect(
		waitForExitAndDrain(proc, proc.stderr, "failed pipe holder", 300),
	).rejects.toThrow(
		/failed pipe holder exited 4 but its stderr pipe did not close within 300 ms: fixture diagnostic/,
	);
});

test("a live child after stderr EOF is reported as the exit timeout", async () => {
	const proc = Bun.spawn(
		["sh", "-c", "echo diagnostic >&2; exec 2>&-; sleep 5"],
		{ stdout: "ignore", stderr: "pipe" },
	);
	await expect(
		waitForExitAndDrain(proc, proc.stderr, "live fixture", 400),
	).rejects.toThrow(
		/live fixture did not exit within 400 ms after its stderr closed/,
	);
	expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
});

test("a child killed by a signal keeps the signal and diagnostic", async () => {
	const proc = child(`
console.error("diagnostic");
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
  stdio: ["ignore", "ignore", "inherit"],
});
setInterval(() => {}, 1000);
`);
	await new Promise((resolve) => setTimeout(resolve, 100));
	proc.kill("SIGTERM");
	await expect(
		waitForExitAndDrain(proc, proc.stderr, "signalled fixture", 400),
	).rejects.toThrow(
		/signalled fixture exited from SIGTERM but its stderr pipe did not close within 400 ms: diagnostic/,
	);
});
