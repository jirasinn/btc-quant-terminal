#!/usr/bin/env bash
# PostgreSQL backup for the production stack (docker-compose.prod.yml).
#
# Run on the VPS from the repo directory (where .env.prod lives):
#   ./scripts/backup-db.sh
#
# What it does:
#   1. pg_dump (custom format, -Fc) inside the postgres container, written to
#      $BACKUP_DIR/btc-YYYYmmddTHHMMSSZ.dump (UTC timestamp, file mode 600).
#   2. Verifies the dump with `pg_restore --list` and checks that the
#      positions / ledger_entries / exchange_orders table data are present.
#   3. Writes a .sha256 next to the dump.
#   4. Optional off-box copy: OFFSITE_CMD is run with the dump path as "$1".
#   5. Deletes btc-*.dump files older than RETENTION_DAYS (only after a good dump).
#
# Environment (all optional):
#   BACKUP_DIR       default: $HOME/backups
#   RETENTION_DAYS   default: 14
#   OFFSITE_CMD      e.g. 'scp -q "$1" me@100.a.b.c:btc-backups/'
#                    or   'rclone copy "$1" encrypted-remote:btc-backups/'
#
# Exit codes: 0 ok · 1 usage/config · 2 docker/postgres not available, or dump failed
#             · 3 verification failed · 4 off-box copy failed (local dump kept)
# Nothing alerts on a failure yet: check backup.log (see DEPLOY-VPS-TH.md step 6).
#
# The dump contains secrets (e.g. notification tokens stored in the account
# table). Keep it private; copy it off-box only to a private or encrypted target.
#
# Suggested crontab (VPS clock in UTC; 02:17 UTC is away from the 4H bar closes):
#   (create the log directory first: mkdir -p ~/backups && chmod 700 ~/backups)
#   17 2 * * * cd $HOME/btc-quant-terminal && ./scripts/backup-db.sh >> $HOME/backups/backup.log 2>&1
# Also run it by hand before every deploy (db-init applies migrations).
#
# Requires: docker with the compose plugin, and permission to run docker.
# Does not install anything and never prints values from .env.prod.

set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_DIR"

COMPOSE_FILE="docker-compose.prod.yml"
ENV_FILE=".env.prod"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

log() { printf '%s backup-db: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { code="$1"; shift; log "ERROR: $*"; exit "$code"; }

[ -f "$COMPOSE_FILE" ] || die 1 "$COMPOSE_FILE not found in $REPO_DIR"
[ -f "$ENV_FILE" ] || die 1 "$ENV_FILE not found in $REPO_DIR"
case "$RETENTION_DAYS" in ''|*[!0-9]*) die 1 "RETENTION_DAYS must be a whole number" ;; esac

# Read one KEY=value from .env.prod without sourcing the file (no code execution,
# no export of secrets). Last assignment wins, surrounding quotes are stripped.
read_env() {
  local key="$1" default="$2" value
  value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | tr -d '\r')"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  printf '%s' "${value:-$default}"
}

# Same defaults as docker-compose.prod.yml
PG_USER="$(read_env POSTGRES_USER btcquant)"
PG_DB="$(read_env POSTGRES_DB btc_terminal)"

dc() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# One backup at a time
if command -v flock >/dev/null 2>&1; then
  exec 9>"$BACKUP_DIR/.backup-db.lock"
  flock -n 9 || die 1 "another backup is running"
fi

command -v docker >/dev/null 2>&1 || die 2 "docker is not installed or not on PATH"
if ! running="$(dc ps --status running --services 2>/dev/null)"; then
  die 2 "cannot reach docker (is the daemon running, and may this user run docker?)"
fi
grep -qx postgres <<<"$running" \
  || die 2 "the postgres container is not running (start it: docker compose -f $COMPOSE_FILE --env-file $ENV_FILE up -d postgres)"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/btc-$TS.dump"
TMP="$OUT.tmp"
LIST="$OUT.list.tmp"
cleanup() { rm -f "$TMP" "$LIST"; }
trap cleanup EXIT

log "dumping database '$PG_DB' as '$PG_USER' -> $OUT"
# -T: no TTY, so the binary stream is not altered. No pipe: the exit code is pg_dump's.
if ! dc exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" -Fc > "$TMP"; then
  die 2 "pg_dump failed inside the running postgres container (see the error above: database, role or disk)"
fi
[ -s "$TMP" ] || die 2 "dump file is empty"

# Verify: the archive TOC must be readable and contain the core tables' data.
if ! dc exec -T postgres pg_restore --list < "$TMP" > "$LIST"; then
  die 3 "pg_restore --list could not read the dump"
fi
for table in positions ledger_entries exchange_orders; do
  grep -Eq "TABLE DATA public ${table}( |$)" "$LIST" \
    || die 3 "dump has no table data entry for '$table'"
done

mv "$TMP" "$OUT"
if command -v sha256sum >/dev/null 2>&1; then
  ( cd "$BACKUP_DIR" && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256" )
fi
SIZE="$(du -h "$OUT" | cut -f1)"
log "ok: $OUT ($SIZE, verified)"

OFFSITE_STATUS=0
if [ -n "${OFFSITE_CMD:-}" ]; then
  log "off-box copy: running OFFSITE_CMD"
  if sh -c "$OFFSITE_CMD" offsite "$OUT"; then
    log "off-box copy ok"
  else
    OFFSITE_STATUS=4
    log "ERROR: off-box copy failed (local dump kept)"
  fi
else
  log "OFFSITE_CMD not set: dump exists on this VPS only"
fi

# Retention: only after a verified dump, only our own file pattern.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'btc-*.dump' -mtime +"$RETENTION_DAYS" -print \
  | while IFS= read -r old; do
      rm -f "$old" "$old.sha256"
      log "pruned $old"
    done \
  || log "WARN: pruning old dumps failed (new dump is fine)"

exit "$OFFSITE_STATUS"
