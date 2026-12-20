#!/usr/bin/env bash
# CARMEN — One-Command Full Capability Docker Installer (Linux / Ubuntu / macOS)
# Runs the complete 18-step idempotent Docker installation workflow.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$SCRIPT_DIR/carmen.sh" install "$@"
