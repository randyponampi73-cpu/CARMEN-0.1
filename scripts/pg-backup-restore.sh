#!/usr/bin/env bash
# CARMEN PostgreSQL Operational Backup & Restore Utility
#
# Usage:
#   DATABASE_URL=postgresql://... ./scripts/pg-backup-restore.sh backup [output_file.dump]
#   DATABASE_URL=postgresql://... ./scripts/pg-backup-restore.sh verify <backup_file.dump>
#   DATABASE_URL=postgresql://... ./scripts/pg-backup-restore.sh restore <backup_file.dump> --confirm
set -euo pipefail
umask 077
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"

CMD="${1:-}"
TARGET_URL="${DIRECT_URL:-${DATABASE_URL:-}}"

if [ -z "$CMD" ] || [ "$CMD" = "-h" ] || [ "$CMD" = "--help" ]; then
  cat <<'EOF'
CARMEN PostgreSQL Backup & Restore Utility
  backup [file.dump]        Create a compressed pg_dump custom-format archive + SHA-256 checksum
  verify <file.dump>        Verify checksum (if .sha256 exists) and archive table-of-contents via pg_restore --list
  restore <file.dump> --confirm
                            Restore archive cleanly into DATABASE_URL (requires explicit --confirm)
EOF
  exit 0
fi

case "$CMD" in
  backup)
    if [ -z "$TARGET_URL" ]; then
      echo "ERROR: DATABASE_URL (or DIRECT_URL) must be set." >&2
      exit 1
    fi
    command -v pg_dump >/dev/null 2>&1 || { echo "ERROR: pg_dump not installed." >&2; exit 1; }
    OUT_FILE="${2:-./backups/carmen-pg-$(date -u +%Y%m%dT%H%M%SZ).dump}"
    mkdir -p "$(dirname "$OUT_FILE")"
    pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$OUT_FILE" "$TARGET_URL"
    if [ ! -s "$OUT_FILE" ]; then
      echo "ERROR: Backup archive is empty: $OUT_FILE" >&2
      rm -f "$OUT_FILE"
      exit 1
    fi
    chmod 600 "$OUT_FILE"
    sha256sum "$OUT_FILE" > "${OUT_FILE}.sha256"
    chmod 600 "${OUT_FILE}.sha256"
    echo "[CARMEN] Backup created: $OUT_FILE ($(wc -c < "$OUT_FILE") bytes)"
    echo "[CARMEN] Checksum saved: ${OUT_FILE}.sha256"
    ;;
  verify)
    IN_FILE="${2:-}"
    if [ -z "$IN_FILE" ] || [ ! -f "$IN_FILE" ]; then
      echo "ERROR: Backup file not found: $IN_FILE" >&2
      exit 1
    fi
    command -v pg_restore >/dev/null 2>&1 || { echo "ERROR: pg_restore not installed." >&2; exit 1; }
    if [ -f "${IN_FILE}.sha256" ]; then
      sha256sum -c "${IN_FILE}.sha256"
    fi
    ITEMS="$(pg_restore --list "$IN_FILE" | wc -l)"
    echo "[CARMEN] Archive verified: $IN_FILE ($ITEMS TOC entries)"
    ;;
  restore)
    IN_FILE="${2:-}"
    CONFIRM="${3:-}"
    if [ -z "$TARGET_URL" ]; then
      echo "ERROR: DATABASE_URL (or DIRECT_URL) must be set." >&2
      exit 1
    fi
    if [ -z "$IN_FILE" ] || [ ! -f "$IN_FILE" ]; then
      echo "ERROR: Backup file not found: $IN_FILE" >&2
      exit 1
    fi
    if [ "$CONFIRM" != "--confirm" ]; then
      echo "ERROR: Restore overwrites database objects. Pass --confirm explicitly." >&2
      exit 1
    fi
    command -v pg_restore >/dev/null 2>&1 || { echo "ERROR: pg_restore not installed." >&2; exit 1; }
    if [ -f "${IN_FILE}.sha256" ]; then
      sha256sum -c "${IN_FILE}.sha256"
    fi
    pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --dbname="$TARGET_URL" "$IN_FILE"
    echo "[CARMEN] Restore completed successfully from $IN_FILE"
    ;;
  *)
    echo "ERROR: Unknown command '$CMD'. Use backup, verify, or restore." >&2
    exit 1
    ;;
esac
