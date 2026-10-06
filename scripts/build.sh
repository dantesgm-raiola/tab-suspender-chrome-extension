#!/usr/bin/env bash
#
# Thin wrapper around the Makefile, kept so existing instructions keep working.
#
#   ./scripts/build.sh            # same as: make all
#   ./scripts/build.sh --zip-only # same as: make zip
#
# Run `make help` for the full list of targets.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${1:-}" == "--zip-only" ]]; then
    exec make -C "$ROOT" zip
fi

exec make -C "$ROOT" all
