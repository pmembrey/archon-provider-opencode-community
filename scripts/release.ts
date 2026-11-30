import manifest from "../archon-plugin.json";
import { isSemver } from "../src/semver.ts";

export function assertSupportedArchon(
	version: unknown,
	range: string,
): asserts version is string {
	if (typeof version !== "string" || version.trim().length === 0)
		throw new Error(
			`Archon package.json has no version; this provider requires ${range}`,
		);
	if (!isSemver(version))
		throw new Error(
			`Archon package.json version ${version} is not a valid semantic version; this provider requires ${range}`,
		);
	if (!Bun.semver.satisfies(version, range))
		throw new Error(
			`Archon ${version} does not satisfy this provider's compatibility range ${range}`,
		);
}

export function providerAssetName(
	platform = process.platform,
	arch = process.arch,
): string {
	const os = platform === "win32" ? "windows" : platform;
	return `${manifest.executable}-${os}-${arch}${platform === "win32" ? ".exe" : ""}`;
}

export function checksumForAsset(checksums: string, asset: string): string {
	for (const match of checksums.matchAll(
		/^([0-9a-f]{64})[ \t]+\*?(\S+)\r?$/gm,
	)) {
		if (match[2] === asset) return match[1];
	}
	throw new Error(`No valid SHA-256 checksum for ${asset}`);
}
