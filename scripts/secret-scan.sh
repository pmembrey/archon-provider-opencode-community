#!/bin/sh
set -eu
# Scans the complete git history for credentials with the same two scanners
# and pinned versions as .github/workflows/secret-scan.yml.
#
#   brew install gitleaks trufflehog   (once; or export GITLEAKS_BIN / TRUFFLEHOG_BIN)
#   bun run secret-scan
#
# A non-zero exit from either tool means findings: review the reported line
# before pushing anything.
cd "$(dirname "$0")/.."

gitleaks=${GITLEAKS_BIN:-gitleaks}
trufflehog=${TRUFFLEHOG_BIN:-trufflehog}

echo "== gitleaks =="
"$gitleaks" detect --redact --source .

echo "== trufflehog =="
"$trufflehog" git file://. --only-verified --fail --no-update

echo "secret scan clean"
