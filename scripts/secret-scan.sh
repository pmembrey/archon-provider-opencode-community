#!/bin/sh
set -u
# Scans the complete git history for credentials with the same two scanners
# and pinned versions as .github/workflows/ci.yml (CI runs this file).
#
#   brew install gitleaks trufflehog   (once; or export GITLEAKS_BIN / TRUFFLEHOG_BIN)
#   bun run secret-scan
#
# A non-zero exit from either tool means findings or a scanner failure: review
# the output before pushing anything. Both scanners run so that one tool's
# findings never hide the other's. Each scanner is checked for availability
# separately: a missing scanner is reported, the remaining scanner still runs,
# and the combined outcome is returned at the end.
#
# trufflehog prints verified secret values in cleartext. Its output is
# suppressed by default so CI logs only receive gitleaks' redacted findings.
# Set SECRET_SCAN_VERBOSE=1 to see the full trufflehog report locally.
cd "$(dirname "$0")/.." || {
	echo "secret scan: failed to change to the repository root" >&2
	exit 2
}

gitleaks=${GITLEAKS_BIN:-gitleaks}
trufflehog=${TRUFFLEHOG_BIN:-trufflehog}

verbose=${SECRET_SCAN_VERBOSE:-0}
ci_log=0
# Raw trufflehog findings must never reach CI logs, including when a verbose
# request is inherited from the environment. Local runs can still opt in.
if [ "${GITHUB_ACTIONS:-}" = "true" ] || [ "${CI:-}" = "true" ]; then
	ci_log=1
	verbose=0
fi

gitleaks_status="not run"
trufflehog_status="not run"
missing=0
failed=0

if ! command -v "$gitleaks" >/dev/null 2>&1; then
	echo "secret scan: missing scanner '$gitleaks' (brew install gitleaks or set GITLEAKS_BIN)" >&2
	missing=1
else
	echo "== gitleaks =="
	gitleaks_status=0
	"$gitleaks" detect --redact --source . || gitleaks_status=$?
	if [ "$gitleaks_status" -ne 0 ]; then
		failed=1
	fi
fi

if ! command -v "$trufflehog" >/dev/null 2>&1; then
	echo "secret scan: missing scanner '$trufflehog' (brew install trufflehog or set TRUFFLEHOG_BIN)" >&2
	missing=1
else
	echo "== trufflehog =="
	trufflehog_status=0
	if [ "$ci_log" -eq 1 ]; then
		"$trufflehog" git file://. --only-verified --fail --no-update >/dev/null 2>&1 ||
			trufflehog_status=$?
	elif [ "$verbose" = "1" ]; then
		"$trufflehog" git file://. --only-verified --fail --no-update ||
			trufflehog_status=$?
	else
		"$trufflehog" git file://. --only-verified --fail --no-update >/dev/null ||
			trufflehog_status=$?
	fi
	if [ "$trufflehog_status" -ne 0 ]; then
		failed=1
	fi
fi

if [ "$failed" -ne 0 ]; then
	echo "secret scan: scanner reported findings or failed (gitleaks: $gitleaks_status, trufflehog: $trufflehog_status)" >&2
	exit 1
fi

if [ "$missing" -ne 0 ]; then
	echo "secret scan: one or more scanners are missing (see above)" >&2
	exit 2
fi

echo "secret scan clean"
