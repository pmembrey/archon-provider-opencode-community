#!/bin/sh
set -u
# Scans the complete git history for credentials with the same two scanners
# and pinned versions as .github/workflows/ci.yml (CI runs this file).
#
#   brew install gitleaks trufflehog   (once; or export GITLEAKS_BIN / TRUFFLEHOG_BIN)
#   bun run secret-scan
#
# A non-zero exit from either tool means findings: review the reported line
# before pushing anything. Both scanners always run so that one tool's
# findings never hide the other's.
cd "$(dirname "$0")/.."

gitleaks=${GITLEAKS_BIN:-gitleaks}
trufflehog=${TRUFFLEHOG_BIN:-trufflehog}

if ! command -v "$gitleaks" >/dev/null 2>&1; then
	echo "secret scan: missing scanner '$gitleaks' (brew install gitleaks or set GITLEAKS_BIN)" >&2
	exit 2
fi
if ! command -v "$trufflehog" >/dev/null 2>&1; then
	echo "secret scan: missing scanner '$trufflehog' (brew install trufflehog or set TRUFFLEHOG_BIN)" >&2
	exit 2
fi

status=0

echo "== gitleaks =="
"$gitleaks" detect --redact --source . || status=$?

echo "== trufflehog =="
"$trufflehog" git file://. --only-verified --fail --no-update || status=$?

if [ "$status" -ne 0 ]; then
	echo "secret scan: findings reported (last exit status $status)" >&2
	exit 1
fi

echo "secret scan clean"
