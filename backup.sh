#!/usr/bin/env bash
# =============================================================================
# Personal Finance Plugin — Full Backup Script
#
# Creates a private (0600) .tar.gz archive containing:
#   1. A consistent WAL-safe snapshot of finance.db (accounts, transactions,
#      holdings, budgets, rules, alert states, and encrypted SimpleFIN tokens)
#   2. An OpenSSL-encrypted copy of the AES-256 master key (master.key.enc)
#      from ${DATA_DIR}/.master.key or macOS Keychain
#   3. manifest.json with backup metadata
# =============================================================================
set -euo pipefail
umask 077

# -----------------------------------------------------------------------------
# Defaults & CLI Argument Parsing
# -----------------------------------------------------------------------------
DEFAULT_DATA_DIR="${PF_DATA_DIR:-${PERSONAL_FINANCE_DATA_DIR:-$HOME/.gemini/antigravity/plugin_data/personal-finance}}"
DATA_DIR="$DEFAULT_DATA_DIR"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
OUT_PATH="$HOME/Backups/personal-finance/personal-finance-backup-${TIMESTAMP}.tar.gz"
INCLUDE_KEY=1
PASSPHRASE_FILE=""

KEYCHAIN_SERVICE="${PERSONAL_FINANCE_KEYCHAIN_SERVICE:-antigravity-personal-finance-plugin}"
KEYCHAIN_ACCOUNT="local-master-key"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --data-dir <dir>         Plugin data directory containing finance.db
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

DB_PATH="$DATA_DIR/finance.db"
if [[ ! -f "$DB_PATH" ]]; then
  echo "Error: finance.db not found at $DB_PATH" >&2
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
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB_PATH" ".backup '$STAGED_DB'"
  INTEGRITY="$(sqlite3 "$STAGED_DB" "PRAGMA integrity_check;" | head -n 1)"
  if [[ "$INTEGRITY" != "ok" ]]; then
    echo "Error: SQLite integrity check failed: $INTEGRITY" >&2
    exit 1
  fi
else
  node -e "
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.prepare('VACUUM INTO ?').run(process.argv[2]);
    const check = new DatabaseSync(process.argv[2], { readOnly: true });
    const row = check.prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
  " "$DB_PATH" "$STAGED_DB"
fi

# -----------------------------------------------------------------------------
# Master Key Export (Encrypted via OpenSSL PBKDF2)
# -----------------------------------------------------------------------------
KEY_SOURCE="none"
KEY_INCLUDED="false"

if [[ "$INCLUDE_KEY" -eq 1 ]]; then
  KEY_HEX=""
  KEYFILE_PATH="$DATA_DIR/.master.key"

  if [[ -f "$KEYFILE_PATH" ]]; then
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

cat > "$STAGE_DIR/manifest.json" <<EOF
{
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "hostname": "$(hostname)",
  "pluginVersion": "$PLUGIN_VERSION",
  "dataDir": "$DATA_DIR",
  "dbSizeBytes": $DB_SIZE_BYTES,
  "keyIncluded": $KEY_INCLUDED,
  "keySource": "$KEY_SOURCE"
}
EOF

mkdir -p "$(dirname "$OUT_PATH")"
FILES_TO_PACK=("finance.db" "manifest.json")
if [[ "$KEY_INCLUDED" == "true" ]]; then
  FILES_TO_PACK+=("master.key.enc")
fi
if [[ -f "$SCRIPT_DIR/restore.sh" ]]; then
  cp "$SCRIPT_DIR/restore.sh" "$STAGE_DIR/restore.sh"
  chmod 700 "$STAGE_DIR/restore.sh"
  FILES_TO_PACK+=("restore.sh")
fi

tar -czf "$OUT_PATH" -C "$STAGE_DIR" "${FILES_TO_PACK[@]}"
chmod 600 "$OUT_PATH"

ARCHIVE_SIZE="$(du -h "$OUT_PATH" | awk '{print $1}')"
echo "Backup complete: $OUT_PATH ($ARCHIVE_SIZE)"
