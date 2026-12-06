#!/usr/bin/env sh
# Everything to run before a release, in one go. Stops at the first failure.
#   sh scripts/check.sh   plugin, engine, pane, web server and FSRS
set -e
cd "$(dirname "$0")/.."

echo '== plugin validate'; claude plugin validate .
echo '== plugin test';     claude plugin test .
echo '== web server';      node tests/web-server.cjs
echo '== FSRS reference';  node tests/fsrs-ref.cjs
echo 'All checks passed.'
