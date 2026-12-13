import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { IAgentProvider } from "@archon/provider-contract";
import pkg from "../package.json";
import { SUPPORTED_OPENCODE_RANGE } from "./constants";
import { isSemver } from "./semver";

const exec = promisify(execFile);
const TIMEOUT_MS = 10_000;
const check = { id: "opencode-runtime", label: "OpenCode CLI" };
const installRemedy =
	"Install OpenCode 2.4.3 or newer within the 2.x series and add it to PATH.";

type ProbeOptions = { signal?: AbortSignal; timeout: number };
export type VersionProbe = (
	command: string,
	args: string[],
	options: ProbeOptions,
) => Promise<{ stdout: string }>;

const runVersion: VersionProbe = (command, args, options) =>
	exec(command, args, options);

export class UnsupportedRuntimeError extends Error {}

export function requireSupportedRuntime(version: unknown) {
	if (typeof version !== "string" || !isSemver(version))
		throw new UnsupportedRuntimeError(
			"OpenCode returned an unrecognized version.",
		);
	if (!Bun.semver.satisfies(version, SUPPORTED_OPENCODE_RANGE))
		throw new UnsupportedRuntimeError(
			`OpenCode ${version} is outside the supported ${SUPPORTED_OPENCODE_RANGE} range.`,
		);
}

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

type PathCandidate = { path: string; executable: boolean };

export type PathLookup = (
	command: string,
) => Promise<PathCandidate | undefined>;

// On Bun, a non-executable file in PATH is reported as ENOENT rather than
// EACCES. Distinguish it from a missing CLI before suggesting an install.
async function findOnPath(command: string): Promise<PathCandidate | undefined> {
	const names =
		process.platform === "win32"
			? [`${command}.exe`, `${command}.cmd`, command]
			: [command];
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		for (const name of names) {
			const candidate = join(directory, name);
			let info: Awaited<ReturnType<typeof stat>>;
			try {
				info = await stat(candidate);
			} catch {
				continue;
			}
			if (!info.isFile()) continue;
			try {
				await access(candidate, constants.X_OK);
				return { path: candidate, executable: true };
			} catch {
				return { path: candidate, executable: false };
			}
		}
	}
	return undefined;
}

export function createDiagnose(
	probe: VersionProbe = runVersion,
	locate: PathLookup = findOnPath,
): NonNullable<IAgentProvider["diagnose"]> {
	return async ({ signal }) => {
		signal.throwIfAborted();
		let stdout: string;
		try {
			({ stdout } = await probe("opencode", ["--version"], {
				signal,
				timeout: TIMEOUT_MS,
			}));
		} catch (cause) {
			signal.throwIfAborted();
			const error = cause as {
				code?: unknown;
				killed?: unknown;
				signal?: unknown;
			};
			// execFile sets killed only when its own timeout fired. A child that
			// received SIGTERM from elsewhere reports signal without killed.
			if (error?.killed === true)
				return failed(
					`opencode --version did not finish within ${TIMEOUT_MS / 1000} seconds.`,
					"Check that the OpenCode executable starts correctly, then try again.",
				);
			if (error?.code === "ENOENT") {
				const candidate = await locate("opencode");
				if (candidate && !candidate.executable)
					return failed(
						`OpenCode at ${candidate.path} is not executable.`,
						"Check the executable permissions and try again.",
					);
				if (candidate)
					return failed(
						`OpenCode at ${candidate.path} could not be executed.`,
						"Check the executable and its interpreter, then try again.",
					);
				return failed(
					"OpenCode is not installed or is not on PATH.",
					installRemedy,
				);
			}
			if (error?.code === "EACCES")
				return failed(
					"OpenCode is not executable.",
					"Check the executable permissions and try again.",
				);
			if (error?.signal === "SIGTERM" || error?.signal === "SIGKILL")
				return failed(
					"opencode --version was terminated before it reported a version.",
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
		try {
			requireSupportedRuntime(version);
		} catch (error) {
			if (error instanceof UnsupportedRuntimeError)
				return failed(error.message, installRemedy);
			throw error;
		}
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
