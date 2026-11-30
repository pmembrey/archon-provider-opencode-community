import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { IAgentProvider } from "@archon/provider-contract";
import pkg from "../package.json";
import { SUPPORTED_OPENCODE_RANGE } from "./constants";

const exec = promisify(execFile);
const check = { id: "opencode-runtime", label: "OpenCode CLI" };
const installRemedy =
	"Install OpenCode 2.3.2 or newer within the 2.x series and add it to PATH.";

type ProbeOptions = { signal?: AbortSignal; timeout: number };
export type VersionProbe = (
	command: string,
	args: string[],
	options: ProbeOptions,
) => Promise<{ stdout: string }>;

const runVersion: VersionProbe = (command, args, options) =>
	exec(command, args, options);

function failed(message: string, remedy?: string) {
	return {
		checks: [
			{
				...check,
				status: "fail" as const,
				message,
				...(remedy ? { remedy } : {}),
			},
		],
	};
}

function isSemver(value: string) {
	try {
		Bun.semver.order(value, "0.0.0");
		return true;
	} catch {
		return false;
	}
}

export function createDiagnose(
	probe: VersionProbe = runVersion,
): NonNullable<IAgentProvider["diagnose"]> {
	return async ({ signal }) => {
		signal.throwIfAborted();
		let stdout: string;
		try {
			({ stdout } = await probe("opencode", ["--version"], {
				signal,
				timeout: 10_000,
			}));
		} catch (cause) {
			signal.throwIfAborted();
			const error = cause as {
				code?: unknown;
				killed?: unknown;
				signal?: unknown;
			};
			if (error?.code === "ENOENT")
				return failed(
					"OpenCode is not installed or is not on PATH.",
					installRemedy,
				);
			if (error?.code === "EACCES")
				return failed(
					"OpenCode is not executable.",
					"Check the executable permissions and try again.",
				);
			if (error?.killed === true || error?.signal === "SIGTERM")
				return failed(
					"opencode --version did not finish within 10 seconds.",
					"Check that the OpenCode executable starts correctly, then try again.",
				);
			return failed("Could not run opencode --version.", installRemedy);
		}
		const version = stdout.trim().replace(/^opencode v?/u, "");
		if (!version)
			return failed(
				"opencode --version returned an empty version.",
				installRemedy,
			);
		if (!isSemver(version))
			return failed(
				"opencode --version returned an unrecognized version.",
				installRemedy,
			);
		if (!Bun.semver.satisfies(version, SUPPORTED_OPENCODE_RANGE))
			return failed(
				`OpenCode ${version} is outside the supported ${SUPPORTED_OPENCODE_RANGE} range.`,
				installRemedy,
			);
		return {
			checks: [
				{
					...check,
					status: "ok",
					message: `OpenCode ${version}, plugin client ${pkg.dependencies["@opencode/client"]}`,
				},
			],
		};
	};
}
