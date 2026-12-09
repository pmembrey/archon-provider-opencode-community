import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IAgentProvider } from "@archon/provider-contract";
import { SUPPORTED_OPENCODE_RANGE } from "../src/constants";
import { createDiagnose, type VersionProbe } from "../src/diagnose";

function diagnoseWith(outcome: unknown, options?: { signal?: AbortSignal }) {
	const probe: VersionProbe = async (_command, _args, probeOptions) => {
		expect(probeOptions.timeout).toBe(10_000);
		if (outcome instanceof Error) throw outcome;
		return { stdout: String(outcome) };
	};
	const diagnose: NonNullable<IAgentProvider["diagnose"]> = createDiagnose(
		probe,
		async () => undefined,
	);
	return diagnose({
		signal: options?.signal ?? new AbortController().signal,
	});
}

function errorWith(fields: Record<string, unknown>) {
	return Object.assign(new Error("probe failed"), fields);
}

async function diagnoseReal(script: string, mode: number) {
	const directory = await mkdtemp(join(tmpdir(), "archon-diagnose-"));
	const previous = process.env.PATH;
	try {
		const file = join(directory, "opencode");
		await writeFile(file, script, { mode });
		await chmod(file, mode);
		process.env.PATH = directory;
		return await createDiagnose()({
			signal: new AbortController().signal,
		});
	} finally {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
		await rm(directory, { recursive: true, force: true });
	}
}

test("accepts every supported 2.x OpenCode version", async () => {
	for (const version of ["2.4.3", "2.4.4", "2.4.5", "2.5.1"]) {
		const { checks } = await diagnoseWith(`opencode v${version}\n`);
		expect(checks[0]).toMatchObject({
			id: "opencode-runtime",
			status: "ok",
		});
		expect(checks[0].message).toContain(`OpenCode ${version}`);
	}
});

test("rejects versions outside the supported range", async () => {
	for (const version of ["2.0.0", "2.3.2", "2.4.2", "3.0.0"]) {
		const { checks } = await diagnoseWith(`opencode v${version}\n`);
		expect(checks[0]).toMatchObject({ status: "fail" });
		expect(checks[0].message).toContain(SUPPORTED_OPENCODE_RANGE);
		expect(checks[0].remedy).toContain("2.4.3");
	}
});

test("reports empty and unparseable version output distinctly", async () => {
	const empty = await diagnoseWith("\n");
	expect(empty.checks[0]).toMatchObject({ status: "fail" });
	expect(empty.checks[0].message).toContain("empty version");

	const garbled = await diagnoseWith("opencode (development build)\n");
	expect(garbled.checks[0]).toMatchObject({ status: "fail" });
	expect(garbled.checks[0].message).toContain("unrecognized version");
});

test("distinguishes a missing, non-executable, terminated and timed-out CLI", async () => {
	const missing = await diagnoseWith(errorWith({ code: "ENOENT" }));
	expect(missing.checks[0].message).toContain("not installed");
	expect(missing.checks[0].remedy).toContain("PATH");

	const denied = await diagnoseWith(errorWith({ code: "EACCES" }));
	expect(denied.checks[0].message).toContain("not executable");

	const timedOut = await diagnoseWith(
		errorWith({ code: null, killed: true, signal: "SIGTERM" }),
	);
	expect(timedOut.checks[0].message).toContain(
		"did not finish within 10 seconds",
	);

	const terminated = await diagnoseWith(
		errorWith({ code: null, killed: false, signal: "SIGTERM" }),
	);
	expect(terminated.checks[0].message).toContain("terminated before");
	expect(terminated.checks[0].message).not.toContain("10 seconds");

	const failed = await diagnoseWith(errorWith({ code: 1 }));
	expect(failed.checks[0].message).toBe("Could not run opencode --version.");
});

test.skipIf(process.platform === "win32")(
	"reports a non-executable PATH entry as not executable",
	async () => {
		const { checks } = await diagnoseReal(
			"#!/bin/sh\necho 'opencode v2.4.3'\n",
			0o644,
		);
		expect(checks[0]).toMatchObject({ status: "fail" });
		expect(checks[0].message).toContain("is not executable");
	},
);

test.skipIf(process.platform === "win32")(
	"does not turn an immediately terminated process into a timeout",
	async () => {
		const { checks } = await diagnoseReal("#!/bin/sh\nkill -TERM $$\n", 0o755);
		expect(checks[0]).toMatchObject({ status: "fail" });
		expect(checks[0].message).toContain(
			"terminated before it reported a version",
		);
		expect(checks[0].message).not.toContain("10 seconds");
	},
);

test.skipIf(process.platform === "win32")(
	"rejects a real version followed by trailing text",
	async () => {
		const { checks } = await diagnoseReal(
			"#!/bin/sh\necho 'opencode v2.4.3 junk'\n",
			0o755,
		);
		expect(checks[0]).toMatchObject({ status: "fail" });
		expect(checks[0].message).toContain("unrecognized version");
	},
);

test.skipIf(process.platform === "win32")(
	"accepts a complete version from a real executable",
	async () => {
		const { checks } = await diagnoseReal(
			"#!/bin/sh\necho 'opencode v2.4.3'\n",
			0o755,
		);
		expect(checks[0]).toMatchObject({ status: "ok" });
		expect(checks[0].message).toContain("OpenCode 2.4.3");
	},
);

test("propagates cancellation instead of reporting a failed check", async () => {
	const controller = new AbortController();
	controller.abort(new Error("stop diagnosis"));
	await expect(
		diagnoseWith("opencode v2.4.3\n", { signal: controller.signal }),
	).rejects.toThrow("stop diagnosis");
});
