import { expect, test } from "bun:test";
import type { IAgentProvider } from "@archon/provider-contract";
import { SUPPORTED_OPENCODE_RANGE } from "../src/constants";
import { createDiagnose, type VersionProbe } from "../src/diagnose";

function diagnoseWith(outcome: unknown, options?: { signal?: AbortSignal }) {
	const probe: VersionProbe = async (_command, _args, probeOptions) => {
		expect(probeOptions.timeout).toBe(10_000);
		if (outcome instanceof Error) throw outcome;
		return { stdout: String(outcome) };
	};
	const diagnose: NonNullable<IAgentProvider["diagnose"]> =
		createDiagnose(probe);
	return diagnose({
		signal: options?.signal ?? new AbortController().signal,
	});
}

function errorWith(fields: Record<string, unknown>) {
	return Object.assign(new Error("probe failed"), fields);
}

test("accepts every supported 2.x OpenCode version", async () => {
	for (const version of ["2.3.2", "2.4.1", "2.4.3"]) {
		const { checks } = await diagnoseWith(`opencode v${version}\n`);
		expect(checks[0]).toMatchObject({
			id: "opencode-runtime",
			status: "ok",
		});
		expect(checks[0].message).toContain(`OpenCode ${version}`);
	}
});

test("rejects versions outside the supported range", async () => {
	for (const version of ["2.0.0", "2.2.9", "3.0.0"]) {
		const { checks } = await diagnoseWith(`opencode v${version}\n`);
		expect(checks[0]).toMatchObject({ status: "fail" });
		expect(checks[0].message).toContain(SUPPORTED_OPENCODE_RANGE);
		expect(checks[0].remedy).toContain("2.3.2");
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

test("distinguishes a missing, non-executable and timed-out CLI", async () => {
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

	const failed = await diagnoseWith(errorWith({ code: 1 }));
	expect(failed.checks[0].message).toBe("Could not run opencode --version.");
});

test("propagates cancellation instead of reporting a failed check", async () => {
	const controller = new AbortController();
	controller.abort(new Error("stop diagnosis"));
	await expect(
		diagnoseWith("opencode v2.3.2\n", { signal: controller.signal }),
	).rejects.toThrow("stop diagnosis");
});
