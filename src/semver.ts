// The SemVer 2.0.0 grammar. Bun's semver helpers accept trailing text such as
// "2.3.2 junk" or "0.18.0.0", so callers validate the complete string first.
export const semverPattern =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

export function isSemver(value: string) {
	return semverPattern.test(value);
}
