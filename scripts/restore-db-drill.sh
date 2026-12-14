#!/usr/bin/env bash
# Restore drill: prove that a backup made by scripts/backup-db.sh can actually be restored.
#
# Run on the VPS from the repo directory (monthly, and after any change to the backup setup):
#   ./scripts/restore-db-drill.sh                       # newest $BACKUP_DIR/btc-*.dump
#   ./scripts/restore-db-drill.sh ~/backups/btc-20261214T021700Z.dump
#
# What it does:
#   1. Starts a THROWAWAY postgres container (same major version as production,
#      no network, random password). The production database is never written to.
#   2. Restores the dump into it with pg_restore --exit-on-error.
#   3. Checks:
#      - the core tables exist
#      - the account row exists
#      - the ledger sums to 0 overall and per journal
#      - prints row counts of positions / ledger_entries / exchange_orders (and others)
#        next to the live database's counts. The live counts come from a read-only
#        transaction.
#   4. Removes the throwaway container AND its anonymous data volume (docker rm -f -v),
#      also on error or Ctrl-C. The restored copy contains secrets, so nothing may be left.
#
# Environment (all optional):
#   BACKUP_DIR     default: $HOME/backups
#   DRILL_IMAGE    default: postgres:16-alpine   (keep in step with docker-compose.prod.yml)
#   COMPARE_LIVE   default: 1  (set 0 to skip the read-only comparison with production)
#
# Exit codes (every non-zero exit prints "DRILL FAIL"):
#   0    DRILL PASS
#   1    DRILL FAIL: a check failed, or a setup step failed (no dump, checksum mismatch,
#        postgres not ready, pg_restore failed, missing compose/env file)
#   130  interrupted (Ctrl-C / SIGTERM)
#   other: an unexpected command failed under `set -e` (e.g. 125 when `docker run` fails)
# Requires: docker with the compose plugin, and permission to run docker. Installs nothing.

set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_DIR"

COMPOSE_FILE="docker-compose.prod.yml"
ENV_FILE=".env.prod"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
DRILL_IMAGE="${DRILL_IMAGE:-postgres:16-alpine}"
COMPARE_LIVE="${COMPARE_LIVE:-1}"
DRILL_DB="restore_drill"

log() { printf '%s restore-drill: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "ERROR: $*"; exit 1; }

# One EXIT trap for every path: remove the throwaway container and its volume, and make
# sure any non-zero exit ends with a DRILL FAIL line.
NAME=""
RESULT_PRINTED=0
on_exit() {
  local rc=$?
  if [ -n "$NAME" ]; then docker rm -f -v "$NAME" >/dev/null 2>&1 || true; fi
  if [ "$rc" -ne 0 ] && [ "$RESULT_PRINTED" -eq 0 ]; then
    log "DRILL FAIL (exit $rc)"
  fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

[ -f "$COMPOSE_FILE" ] || die "$COMPOSE_FILE not found in $REPO_DIR"
[ -f "$ENV_FILE" ] || die "$ENV_FILE not found in $REPO_DIR"

read_env() {
  local key="$1" default="$2" value
  value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | tr -d '\r')"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  printf '%s' "${value:-$default}"
}
PG_USER="$(read_env POSTGRES_USER btcquant)"
PG_DB="$(read_env POSTGRES_DB btc_terminal)"

dc() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

# ---- pick the dump -----------------------------------------------------------
DUMP="${1:-}"
if [ -z "$DUMP" ]; then
  for f in "$BACKUP_DIR"/btc-*.dump; do   # names sort by UTC time, so the last match is the newest
    if [ -f "$f" ]; then DUMP="$f"; fi
  done
fi
[ -n "$DUMP" ] && [ -f "$DUMP" ] || die "no dump found (looked in $BACKUP_DIR; pass a file path)"
log "dump: $DUMP ($(du -h "$DUMP" | cut -f1))"

WARNINGS=0
warn() { log "WARN: $*"; WARNINGS=$((WARNINGS + 1)); }

if [ -n "$(find "$DUMP" -mtime +1 -print)" ]; then
  warn "dump is older than 2 days: is the nightly backup running?"
fi
if [ -f "$DUMP.sha256" ] && command -v sha256sum >/dev/null 2>&1; then
  ( cd "$(dirname "$DUMP")" && sha256sum -c --quiet "$(basename "$DUMP").sha256" ) \
    || die "checksum mismatch for $DUMP"
  log "checksum ok"
fi

# ---- throwaway container -------------------------------------------------------
NAME="btc-restore-drill-$(date -u +%Y%m%dT%H%M%SZ)"
PW="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
log "starting throwaway container $NAME ($DRILL_IMAGE, no network)"
docker run -d --name "$NAME" --network none --label btc.restore-drill=1 \
  -e POSTGRES_USER="$PG_USER" -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB="$DRILL_DB" \
  "$DRILL_IMAGE" >/dev/null

# Wait on TCP 127.0.0.1: the image's temporary init server listens on the socket only,
# so TCP readiness means the final server is up.
ready=0
for _ in $(seq 1 90); do
  if docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U "$PG_USER" -d "$DRILL_DB" >/dev/null 2>&1; then
    ready=1; break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  docker logs --tail 30 "$NAME" >&2 || true
  die "throwaway postgres did not become ready"
fi

docker cp "$DUMP" "$NAME:/tmp/drill.dump" >/dev/null
log "restoring ..."
if ! docker exec -e PGPASSWORD="$PW" "$NAME" pg_restore -h 127.0.0.1 -U "$PG_USER" -d "$DRILL_DB" \
       --no-owner --no-privileges --exit-on-error /tmp/drill.dump; then
  die "pg_restore failed: this backup is NOT restorable"
fi
log "restore ok"

# ---- checks --------------------------------------------------------------------------
q() {
  docker exec -e PGPASSWORD="$PW" "$NAME" \
    psql -h 127.0.0.1 -U "$PG_USER" -d "$DRILL_DB" -At -v ON_ERROR_STOP=1 -c "$1"
}
live_q() {
  dc exec -T -e PGOPTIONS='-c default_transaction_read_only=on' postgres \
    psql -U "$PG_USER" -d "$PG_DB" -At -v ON_ERROR_STOP=1 -c "$1"
}

FAILS=0
fail() { log "FAIL: $*"; FAILS=$((FAILS + 1)); }

live_ok=0
if [ "$COMPARE_LIVE" = "1" ]; then
  if live_q "SELECT 1" >/dev/null 2>&1; then live_ok=1; else warn "live database not reachable: skipping comparison"; fi
fi

printf '\n%-22s %12s %12s\n' "table" "restored" "live-now"
for t in paper_accounts positions ledger_entries exchange_orders position_stop_events shadow_trades runtime_state; do
  if [ "$(q "SELECT to_regclass('public.$t') IS NOT NULL")" != "t" ]; then
    printf '%-22s %12s %12s\n' "$t" "MISSING" "-"
    fail "table $t is missing in the restored database"
    continue
  fi
  restored="$(q "SELECT count(*) FROM public.$t")"
  live="-"
  if [ "$live_ok" -eq 1 ]; then live="$(live_q "SELECT count(*) FROM public.$t" 2>/dev/null || echo '?')"; fi
  printf '%-22s %12s %12s\n' "$t" "$restored" "$live"
  case "$t" in
    paper_accounts) [ "$restored" -ge 1 ] || fail "no account row in the restored database" ;;
    positions|ledger_entries|exchange_orders) [ "$restored" -gt 0 ] || warn "$t has 0 rows in the dump" ;;
  esac
  if [ "$live" != "-" ] && [ "$live" != "?" ] && [ "$restored" -gt "$live" ]; then
    warn "$t: restored ($restored) > live ($live): rows were deleted after the dump, check why"
  fi
done
echo

ledger_sum="$(q "SELECT COALESCE(SUM(amount_thb), 0) FROM ledger_entries")"
unbalanced="$(q "SELECT count(*) FROM (SELECT journal_id FROM ledger_entries GROUP BY journal_id HAVING SUM(amount_thb) <> 0) j")"
log "ledger total = $ledger_sum · unbalanced journals = $unbalanced"
[ "$(q "SELECT COALESCE(SUM(amount_thb), 0) = 0 FROM ledger_entries")" = "t" ] || fail "ledger does not sum to 0"
[ "$unbalanced" = "0" ] || fail "$unbalanced ledger journal(s) do not sum to 0"

open_restored="$(q "SELECT count(*) FROM positions WHERE status IN ('OPEN','CLOSING') AND is_simulated = false")"
log "open/closing positions in the snapshot: $open_restored"

mig_restored="$(q "SELECT COALESCE(MAX(migration_name), '') FROM _prisma_migrations WHERE finished_at IS NOT NULL" 2>/dev/null || echo '')"
[ -n "$mig_restored" ] || fail "no applied migrations recorded in the restored database"
log "latest migration in dump: ${mig_restored:-<none>}"
if [ "$live_ok" -eq 1 ]; then
  mig_live="$(live_q "SELECT COALESCE(MAX(migration_name), '') FROM _prisma_migrations WHERE finished_at IS NOT NULL" 2>/dev/null || echo '')"
  if [ -n "$mig_live" ] && [ "$mig_live" != "$mig_restored" ]; then
    warn "live database is at migration $mig_live: a migration ran after this dump"
  fi
fi

if [ "$FAILS" -eq 0 ]; then
  RESULT_PRINTED=1
  log "DRILL PASS ($WARNINGS warning(s)); throwaway container and volume removed on exit"
  exit 0
fi
RESULT_PRINTED=1
log "DRILL FAIL ($FAILS failure(s), $WARNINGS warning(s))"
exit 1
