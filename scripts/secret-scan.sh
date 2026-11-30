#!/bin/sh
set -u
# Scans the complete git history for credentials with the same two scanners
# and pinned versions as .github/workflows/ci.yml (CI runs this file).
#
#   brew install gitleaks trufflehog   (once; or export GITLEAKS_BIN / TRUFFLEHOG_BIN)
#   bun run secret-scan
#
# A non-zero exit from either tool means findings: review the reported line
# before pushing anything. Both scanners run so that one tool's findings never
# hide the other's. Each scanner is checked for availability separately: a
# missing scanner is reported, the remaining scanner still runs, and the
# combined outcome is returned at the end.
cd "$(dirname "$0")/.."

gitleaks=${GITLEAKS_BIN:-gitleaks}
trufflehog=${TRUFFLEHOG_BIN:-trufflehog}

status=0
missing=0

if ! command -v "$gitleaks" >/dev/null 2>&1; then
	echo "secret scan: missing scanner '$gitleaks' (brew install gitleaks or set GITLEAKS_BIN)" >&2
	missing=1
else
	echo "== gitleaks =="
	"$gitleaks" detect --redact --source . || status=$?
fi

if ! command -v "$trufflehog" >/dev/null 2>&1; then
	echo "secret scan: missing scanner '$trufflehog' (brew install trufflehog or set TRUFFLEHOG_BIN)" >&2
	missing=1
else
	echo "== trufflehog =="
	"$trufflehog" git file://. --only-verified --fail --no-update || status=$?
fi

if [ "$status" -ne 0 ]; then
	echo "secret scan: findings reported (last exit status $status)" >&2
	exit 1
fi

if [ "$missing" -ne 0 ]; then
	echo "secret scan: one or more scanners are missing (see above)" >&2
	exit 2
fi

echo "secret scan clean"
