import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

async function makeScanner(dir: string, name: string, exitCode: number) {
	const path = join(dir, name);
	await writeFile(path, `#!/bin/sh\necho "${name} ran"\nexit ${exitCode}\n`);
	await chmod(path, 0o755);
	return path;
}

async function runScan(
	dir: string,
	missing: "gitleaks" | "trufflehog" | undefined,
	extraEnv: Record<string, string> = {},
) {
	// The runner environment may already be a CI run; every test sets the
	// scanner environment it needs explicitly.
	const env: Record<string, string | undefined> = {
		...process.env,
		GITLEAKS_BIN:
			missing === "gitleaks"
				? join(dir, "missing-gitleaks")
				: join(dir, "gitleaks"),
		TRUFFLEHOG_BIN:
			missing === "trufflehog"
				? join(dir, "missing-trufflehog")
				: join(dir, "trufflehog"),
	};
	delete env.CI;
	delete env.GITHUB_ACTIONS;
	delete env.SECRET_SCAN_VERBOSE;
	Object.assign(env, extraEnv);
	const proc = Bun.spawn(["sh", "scripts/secret-scan.sh"], {
		cwd: repoRoot,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

async function withScanners(
	gitleaksExit: number,
	trufflehogExit: number,
	missing: "gitleaks" | "trufflehog" | undefined,
	fn: (dir: string) => Promise<void>,
) {
	const dir = await mkdtemp(join(tmpdir(), "secret-scan-"));
	try {
		if (missing !== "gitleaks")
			await makeScanner(dir, "gitleaks", gitleaksExit);
		if (missing !== "trufflehog")
			await makeScanner(dir, "trufflehog", trufflehogExit);
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("both scanners run and exit 0 when clean", async () => {
	await withScanners(0, 0, undefined, async (dir) => {
		const { stdout, exitCode } = await runScan(dir, undefined);
		expect(exitCode).toBe(0);
		expect(stdout).toContain("gitleaks ran");
		expect(stdout).toContain("== trufflehog ==");
		// trufflehog prints verified secret values, so its output stays out of CI.
		expect(stdout).not.toContain("trufflehog ran");

		const verbose = await runScan(dir, undefined, {
			SECRET_SCAN_VERBOSE: "1",
		});
		expect(verbose.exitCode).toBe(0);
		expect(verbose.stdout).toContain("trufflehog ran");
	});
});

test("findings from either scanner fail the combined run with both statuses", async () => {
	await withScanners(1, 0, undefined, async (dir) => {
		const { stderr, exitCode } = await runScan(dir, undefined);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("scanner reported findings or failed");
		expect(stderr).toContain("gitleaks: 1");
		expect(stderr).toContain("trufflehog: 0");
	});
});

test("a scanner crash is reported separately from a clean scanner", async () => {
	await withScanners(7, 3, undefined, async (dir) => {
		const { stderr, exitCode } = await runScan(dir, undefined);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("gitleaks: 7");
		expect(stderr).toContain("trufflehog: 3");
	});
});

test("a missing trufflehog never suppresses gitleaks", async () => {
	await withScanners(0, 0, "trufflehog", async (dir) => {
		const { stdout, stderr, exitCode } = await runScan(dir, "trufflehog");
		expect(stdout).toContain("gitleaks ran");
		expect(stderr).toContain("missing scanner '");
		expect(exitCode).toBe(2);
	});
});

test("a missing trufflehog never hides gitleaks findings", async () => {
	await withScanners(1, 0, "trufflehog", async (dir) => {
		const { stdout, stderr, exitCode } = await runScan(dir, "trufflehog");
		expect(stdout).toContain("gitleaks ran");
		expect(stderr).toContain("scanner reported findings or failed");
		expect(exitCode).toBe(1);
	});
});

test("a missing gitleaks never suppresses trufflehog", async () => {
	await withScanners(0, 0, "gitleaks", async (dir) => {
		const { stdout, stderr, exitCode } = await runScan(dir, "gitleaks");
		expect(stdout).toContain("== trufflehog ==");
		expect(stderr).toContain("missing scanner '");
		expect(exitCode).toBe(2);
	});
});

test("trufflehog findings survive a missing gitleaks", async () => {
	await withScanners(0, 1, "gitleaks", async (dir) => {
		const { stderr, exitCode } = await runScan(dir, "gitleaks");
		expect(exitCode).toBe(1);
		expect(stderr).toContain("missing scanner '");
		expect(stderr).toContain("gitleaks: not run");
		expect(stderr).toContain("trufflehog: 1");
	});
});

test("both scanners missing reports the combined failure", async () => {
	await withScanners(1, 1, "gitleaks", async (dir) => {
		await rm(join(dir, "trufflehog"), { force: true });
		const { stderr, exitCode } = await runScan(dir, "gitleaks");
		expect(stderr.match(/missing scanner/g)?.length).toBe(2);
		expect(stderr).toContain("one or more scanners are missing");
		expect(exitCode).toBe(2);
	});
});

const ciModes = [
	["GitHub Actions", { GITHUB_ACTIONS: "true" }],
	["generic CI", { CI: "true" }],
] as const;

test("CI suppresses verbose trufflehog output", async () => {
	await withScanners(0, 0, undefined, async (dir) => {
		for (const [mode, override] of ciModes) {
			const result = await runScan(dir, undefined, {
				...override,
				SECRET_SCAN_VERBOSE: "1",
			});
			expect(result.exitCode, mode).toBe(0);
			expect(result.stdout + result.stderr, mode).not.toContain(
				"trufflehog ran",
			);
		}
	});
});

test("CI hiding trufflehog output still reports a failure", async () => {
	await withScanners(0, 1, undefined, async (dir) => {
		for (const [mode, override] of ciModes) {
			const result = await runScan(dir, undefined, {
				...override,
				SECRET_SCAN_VERBOSE: "1",
			});
			expect(result.exitCode, mode).toBe(1);
			expect(result.stdout + result.stderr, mode).not.toContain(
				"trufflehog ran",
			);
			expect(result.stderr, mode).toContain("trufflehog: 1");
		}
	});
});
