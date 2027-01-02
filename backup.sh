#!/usr/bin/env bash
# =============================================================================
# Personal Finance — Full Backup Script
#
# Creates a private (0600) .tar.gz archive containing:
#   1. A consistent WAL-safe snapshot of finance.db (accounts, transactions,
#      holdings, budgets, rules, alert states, and encrypted SimpleFIN tokens)
#   2. An OpenSSL-encrypted copy of the AES-256 master key (master.key.enc)
#      from ${DATA_DIR}/.master.key
#   3. manifest.json with backup metadata
# =============================================================================
set -euo pipefail
umask 077

# -----------------------------------------------------------------------------
# Defaults & CLI Argument Parsing
# -----------------------------------------------------------------------------
DEFAULT_DATA_DIR="${PF_DATA_DIR:-${PERSONAL_FINANCE_DATA_DIR:-./data}}"
DATA_DIR="$DEFAULT_DATA_DIR"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
OUT_PATH="$HOME/Backups/personal-finance/personal-finance-backup-${TIMESTAMP}.tar.gz"
INCLUDE_KEY=1
PASSPHRASE_FILE=""
VOLUME=""
IMAGE=""

KEYCHAIN_SERVICE="${PERSONAL_FINANCE_KEYCHAIN_SERVICE:-personal-finance}"
if [[ ! "$KEYCHAIN_SERVICE" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "Error: Invalid PERSONAL_FINANCE_KEYCHAIN_SERVICE (allowed: letters, digits, _, ., -)." >&2
  exit 1
fi
KEYCHAIN_ACCOUNT="local-master-key"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --volume <name>          Container volume holding the data (e.g. finance-data);
                           works with podman or docker, including on macOS
  --image <image>          App image used to access the volume (default: the
                           image of the volume's container, else the published one)
  --data-dir <dir>         Data directory containing finance.db
                           (default: $DEFAULT_DATA_DIR)
  --out <path>             Output .tar.gz archive path
                           (default: ~/Backups/personal-finance/personal-finance-backup-YYYYMMDD-HHMMSS.tar.gz)
  --no-key                 Skip exporting the AES-256 master key (DB-only backup)
  --passphrase-file <path> Read OpenSSL encryption passphrase from file (non-interactive)
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --volume)
      VOLUME="${2:-}"
      shift 2
      ;;
    --volume=*)
      VOLUME="${1#--volume=}"
      shift
      ;;
    --image)
      IMAGE="${2:-}"
      shift 2
      ;;
    --image=*)
      IMAGE="${1#--image=}"
      shift
      ;;
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR="${1#--data-dir=}"
      shift
      ;;
    --out)
      OUT_PATH="${2:-}"
      shift 2
      ;;
    --out=*)
      OUT_PATH="${1#--out=}"
      shift
      ;;
    --no-key)
      INCLUDE_KEY=0
      shift
      ;;
    --passphrase-file)
      PASSPHRASE_FILE="${2:-}"
      shift 2
      ;;
    --passphrase-file=*)
      PASSPHRASE_FILE="${1#--passphrase-file=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -n "$VOLUME" ]]; then
  ENGINE="${PF_ENGINE:-}"
  if [[ -z "$ENGINE" ]]; then
    ENGINE="$(command -v podman || command -v docker || true)"
  fi
  if [[ -z "$ENGINE" ]]; then
    echo "Error: --volume needs podman or docker." >&2
    exit 1
  fi
  # Use the image of the container that owns the volume, so the versions match.
  if [[ -z "$IMAGE" ]]; then
    IMAGE="$("$ENGINE" ps -a --filter "volume=$VOLUME" --format '{{.Image}}' | head -n 1)"
    IMAGE="${IMAGE:-ghcr.io/dustinhess/personal-finance:latest}"
  fi
fi
# Runs a throwaway container from the app image with the volume at /data.
in_volume() {
  "$ENGINE" run --rm -i --network none -v "$VOLUME:/data" --entrypoint "$1" "$IMAGE" "${@:2}"
}

DB_PATH="$DATA_DIR/finance.db"
if [[ -n "$VOLUME" ]]; then
  DATA_DIR="volume:$VOLUME"
  if ! "$ENGINE" volume inspect "$VOLUME" >/dev/null 2>&1; then
    echo "Error: no volume named $VOLUME (see: $(basename "$ENGINE") volume ls)" >&2
    exit 1
  fi
  if ! in_volume test -f /data/finance.db </dev/null; then
    echo "Error: finance.db not found in volume $VOLUME" >&2
    exit 1
  fi
elif [[ ! -f "$DB_PATH" ]]; then
  echo "Error: finance.db not found at $DB_PATH" >&2
  echo "If the app runs in a container, use --volume <name> instead." >&2
  exit 1
fi

if [[ -n "$PASSPHRASE_FILE" && ! -f "$PASSPHRASE_FILE" ]]; then
  echo "Error: Passphrase file not found: $PASSPHRASE_FILE" >&2
  exit 1
fi

# -----------------------------------------------------------------------------
# Staging Directory & Cleanup Trap
# -----------------------------------------------------------------------------
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

# -----------------------------------------------------------------------------
# Consistent SQLite Snapshot (WAL-safe)
# -----------------------------------------------------------------------------
STAGED_DB="$STAGE_DIR/finance.db"
if [[ -n "$VOLUME" ]]; then
  # Snapshot inside a container: the volume may not be readable (or even exist) on the host.
  in_volume node --no-warnings -e "
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync('/data/finance.db');
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run('/tmp/snapshot.db');
    const copy = new DatabaseSync('/tmp/snapshot.db');
    if (copy.prepare(\"SELECT 1 FROM sqlite_master WHERE name = 'settings'\").get()) {
      copy.exec(\"PRAGMA secure_delete = ON; DELETE FROM settings WHERE key = 'web_session_secret'; VACUUM\");
    }
    copy.close();
    const row = new DatabaseSync('/tmp/snapshot.db', { readOnly: true }).prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') throw new Error('SQLite integrity check failed');
    process.stdout.write(require('node:fs').readFileSync('/tmp/snapshot.db'));
  " </dev/null > "$STAGED_DB"
elif command -v node >/dev/null 2>&1; then
  node -e "
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.prepare('VACUUM INTO ?').run(process.argv[2]);
    // The sign-in signing key stays out of backups; the server makes a new one after a restore.
    const copy = new DatabaseSync(process.argv[2]);
    if (copy.prepare(\"SELECT 1 FROM sqlite_master WHERE name = 'settings'\").get()) {
      copy.exec(\"PRAGMA secure_delete = ON; DELETE FROM settings WHERE key = 'web_session_secret'; VACUUM\");
    }
    copy.close();
    const check = new DatabaseSync(process.argv[2], { readOnly: true });
    const row = check.prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
  " "$DB_PATH" "$STAGED_DB"
elif command -v sqlite3 >/dev/null 2>&1; then
  ESCAPED_STAGED_DB="${STAGED_DB//\'/\'\'}"
  sqlite3 "$DB_PATH" ".backup '$ESCAPED_STAGED_DB'"
  if [[ -n "$(sqlite3 "$STAGED_DB" "SELECT 1 FROM sqlite_master WHERE name = 'settings';")" ]]; then
    sqlite3 "$STAGED_DB" "PRAGMA secure_delete = ON; DELETE FROM settings WHERE key = 'web_session_secret'; VACUUM;" >/dev/null
  fi
  INTEGRITY="$(sqlite3 "$STAGED_DB" "PRAGMA integrity_check;" | head -n 1)"
  if [[ "$INTEGRITY" != "ok" ]]; then
    echo "Error: SQLite integrity check failed: $INTEGRITY" >&2
    exit 1
  fi
else
  echo "Error: backup.sh requires node (22.13+) or sqlite3 on PATH (or pass --volume <name>)." >&2
  exit 1
fi

# -----------------------------------------------------------------------------
# Master Key Export (Encrypted via OpenSSL PBKDF2)
# -----------------------------------------------------------------------------
KEY_SOURCE="none"
KEY_INCLUDED="false"

if [[ "$INCLUDE_KEY" -eq 1 ]]; then
  KEY_HEX=""
  KEYFILE_PATH="$DATA_DIR/.master.key"

  if [[ -n "$VOLUME" ]]; then
    KEYFILE_PATH="volume $VOLUME"
    KEY_HEX="$(in_volume sh -c 'cat /data/.master.key 2>/dev/null || true' </dev/null | tr -d '[:space:]')"
    if [[ -n "$KEY_HEX" ]]; then KEY_SOURCE="keyfile"; fi
  elif [[ -f "$KEYFILE_PATH" ]]; then
    KEY_HEX="$(tr -d '[:space:]' < "$KEYFILE_PATH")"
    KEY_SOURCE="keyfile"
  elif [[ "$(uname -s)" == "Darwin" ]] && command -v security >/dev/null 2>&1; then
    if KEY_HEX="$(security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w 2>/dev/null | tr -d '[:space:]')"; then
      KEY_SOURCE="macos-keychain"
    else
      KEY_HEX=""
    fi
  fi

  if [[ -n "$KEY_HEX" ]]; then
    if [[ ! "$KEY_HEX" =~ ^[0-9a-fA-F]{64}$ ]]; then
      echo "Error: Master key from $KEY_SOURCE is not a valid 64-char hex key." >&2
      exit 1
    fi
    echo "Encrypting master key ($KEY_SOURCE) into archive..."
    if [[ -n "$PASSPHRASE_FILE" ]]; then
      printf '%s' "$KEY_HEX" | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$PASSPHRASE_FILE" -out "$STAGE_DIR/master.key.enc"
    else
      printf '%s' "$KEY_HEX" | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -out "$STAGE_DIR/master.key.enc"
    fi
    KEY_INCLUDED="true"
  else
    echo "Warning: No master key found in $KEYFILE_PATH or macOS Keychain. Proceeding with DB-only backup." >&2
  fi
fi

# -----------------------------------------------------------------------------
# Manifest & Archive Packaging
# -----------------------------------------------------------------------------
PLUGIN_VERSION="unknown"
if [[ -f "$SCRIPT_DIR/package.json" ]] && command -v node >/dev/null 2>&1; then
  PLUGIN_VERSION="$(node -e "console.log(require(process.argv[1]).version || 'unknown')" "$SCRIPT_DIR/package.json" 2>/dev/null || echo "unknown")"
fi
DB_SIZE_BYTES="$(wc -c < "$STAGED_DB" | tr -d '[:space:]')"

if command -v node >/dev/null 2>&1; then
  node -e "
    const fs = require('node:fs');
    const [out, createdAt, hostname, pluginVersion, dataDir, dbSizeBytes, keyIncluded, keySource] = process.argv.slice(1);
    fs.writeFileSync(out, JSON.stringify({
      createdAt,
      hostname,
      pluginVersion,
      dataDir,
      dbSizeBytes: Number(dbSizeBytes),
      keyIncluded: keyIncluded === 'true',
      keySource,
    }, null, 2) + '\n', { mode: 0o600 });
  " "$STAGE_DIR/manifest.json" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(hostname)" "$PLUGIN_VERSION" "$DATA_DIR" "$DB_SIZE_BYTES" "$KEY_INCLUDED" "$KEY_SOURCE"
else
  json_escape() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g'; }
  cat > "$STAGE_DIR/manifest.json" <<EOF
{
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "hostname": "$(json_escape "$(hostname)")",
  "pluginVersion": "$(json_escape "$PLUGIN_VERSION")",
  "dataDir": "$(json_escape "$DATA_DIR")",
  "dbSizeBytes": $DB_SIZE_BYTES,
  "keyIncluded": $KEY_INCLUDED,
  "keySource": "$(json_escape "$KEY_SOURCE")"
}
EOF
fi

mkdir -p "$(dirname "$OUT_PATH")"
FILES_TO_PACK=("finance.db" "manifest.json")
if [[ "$KEY_INCLUDED" == "true" ]]; then
  FILES_TO_PACK+=("master.key.enc")
fi
tar -czf "$OUT_PATH" -C "$STAGE_DIR" "${FILES_TO_PACK[@]}"
chmod 600 "$OUT_PATH"

ARCHIVE_SIZE="$(du -h "$OUT_PATH" | awk '{print $1}')"
echo "Backup complete: $OUT_PATH ($ARCHIVE_SIZE)"
