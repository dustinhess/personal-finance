#!/usr/bin/env bash
# =============================================================================
# Personal Finance — Full Restore Script
#
# Restores a backup archive created by backup.sh:
#   1. Verifies archive contents and SQLite integrity_check
#   2. Creates a pre-restore safety backup of any existing finance.db
#   3. Replaces finance.db (cleaning stale -wal/-shm files)
#   4. Decrypts master.key.enc and restores it to ${DATA_DIR}/.master.key (--keyfile)
# =============================================================================
set -euo pipefail
umask 077

# -----------------------------------------------------------------------------
# Defaults & CLI Argument Parsing
# -----------------------------------------------------------------------------
DEFAULT_DATA_DIR="${PF_DATA_DIR:-${PERSONAL_FINANCE_DATA_DIR:-./data}}"
DATA_DIR="$DEFAULT_DATA_DIR"
ARCHIVE_PATH=""
SKIP_KEY=0
USE_KEYFILE=0
PASSPHRASE_FILE=""
VOLUME=""
IMAGE=""
ASSUME_YES=0
FORCE_RUNNING=0

KEYCHAIN_SERVICE="${PERSONAL_FINANCE_KEYCHAIN_SERVICE:-personal-finance}"
if [[ ! "$KEYCHAIN_SERVICE" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "Error: Invalid PERSONAL_FINANCE_KEYCHAIN_SERVICE (allowed: letters, digits, _, ., -)." >&2
  exit 1
fi
KEYCHAIN_ACCOUNT="local-master-key"

usage() {
  cat <<EOF
Usage: $(basename "$0") <backup.tar.gz> [options]

Options:
  --volume <name>          Container volume holding the data (e.g. finance-data);
                           works with podman or docker, including on macOS
  --image <image>          App image used to access the volume (default: the
                           image of the volume's container, else the published one)
  --data-dir <dir>         Target data directory
                           (default: $DEFAULT_DATA_DIR)
  --skip-key               Restore finance.db only; do not modify .master.key
  --keyfile                Restore decrypted master key to \${DATA_DIR}/.master.key (0600)
  --passphrase-file <path> Read OpenSSL decryption passphrase from file (non-interactive)
  -y, --yes                Skip interactive confirmation prompt
  --force                  Restore even if the Personal Finance server appears to be running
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
    --skip-key)
      SKIP_KEY=1
      shift
      ;;
    --keyfile)
      USE_KEYFILE=1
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
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    --force)
      FORCE_RUNNING=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [[ -z "$ARCHIVE_PATH" ]]; then
        ARCHIVE_PATH="$1"
        shift
      else
        echo "Unexpected argument: $1" >&2
        usage >&2
        exit 1
      fi
      ;;
  esac
done

if [[ -z "$ARCHIVE_PATH" ]]; then
  echo "Error: Missing <backup.tar.gz> archive path." >&2
  usage >&2
  exit 1
fi

if [[ ! -f "$ARCHIVE_PATH" ]]; then
  echo "Error: Backup archive not found: $ARCHIVE_PATH" >&2
  exit 1
fi

if [[ -n "$PASSPHRASE_FILE" && ! -f "$PASSPHRASE_FILE" ]]; then
  echo "Error: Passphrase file not found: $PASSPHRASE_FILE" >&2
  exit 1
fi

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

# -----------------------------------------------------------------------------
# Extract & Verify Archive
# -----------------------------------------------------------------------------
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

# Reject links and special files. Stream only known members to paths we create ourselves,
# so tar can never create a link or choose where the passphrase will be written.
if ! LC_ALL=C tar -tvzf "$ARCHIVE_PATH" | awk '/^-/ { next } { exit 1 }'; then
  echo "Error: Backup must contain only regular files." >&2
  exit 1
fi
MEMBERS="$(tar -tzf "$ARCHIVE_PATH")"
while IFS= read -r member; do
  case "$member" in
    finance.db|master.key.enc|manifest.json)
      if [[ -e "$STAGE_DIR/$member" ]]; then
        echo "Error: Duplicate backup member: $member" >&2
        exit 1
      fi
      tar -xOzf "$ARCHIVE_PATH" "$member" > "$STAGE_DIR/$member"
      ;;
  esac
done <<< "$MEMBERS"

# Passphrase for master.key.enc (from --passphrase-file, or asked once and passed over fd:3).
INTERACTIVE_PASS=""
prompt_passphrase() {
  if [[ -n "$PASSPHRASE_FILE" || -n "$INTERACTIVE_PASS" ]]; then return; fi
  read -r -s -p "Backup passphrase: " INTERACTIVE_PASS; echo
}

STAGED_DB="$STAGE_DIR/finance.db"
if [[ ! -f "$STAGED_DB" ]]; then
  echo "Error: Archive does not contain finance.db" >&2
  exit 1
fi

if [[ -n "$VOLUME" ]]; then
  if ! "$ENGINE" run --rm -i --network none --entrypoint sh "$IMAGE" -c 'cat > /tmp/check.db && node --no-warnings -e "
    const { DatabaseSync } = require(\"node:sqlite\");
    const row = new DatabaseSync(\"/tmp/check.db\").prepare(\"PRAGMA integrity_check\").get();
    if (!row || row.integrity_check !== \"ok\") process.exit(1);
  "' < "$STAGED_DB"; then
    echo "Error: could not verify the backup's finance.db. Nothing was changed." >&2
    exit 1
  fi
elif command -v sqlite3 >/dev/null 2>&1; then
  INTEGRITY="$(sqlite3 "$STAGED_DB" "PRAGMA integrity_check;" | head -n 1)"
  if [[ "$INTEGRITY" != "ok" ]]; then
    echo "Error: Restored finance.db failed integrity_check: $INTEGRITY" >&2
    exit 1
  fi
else
  node -e "
    const { DatabaseSync } = require('node:sqlite');
    const check = new DatabaseSync(process.argv[1], { readOnly: true });
    const row = check.prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
  " "$STAGED_DB"
fi

# -----------------------------------------------------------------------------
# Decrypt Master Key First (so a wrong passphrase aborts before anything changes)
# -----------------------------------------------------------------------------
KEY_HEX=""
ENC_KEY_FILE="$STAGE_DIR/master.key.enc"
if [[ "$SKIP_KEY" -eq 0 && -f "$ENC_KEY_FILE" ]]; then
  echo "Decrypting master key..."
  prompt_passphrase
  if [[ -n "$PASSPHRASE_FILE" ]]; then
    KEY_HEX="$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$PASSPHRASE_FILE" -in "$ENC_KEY_FILE" 2>/dev/null | tr -d '[:space:]')" || {
      echo "Error: Could not decrypt master key (wrong passphrase?). Nothing was changed." >&2
      exit 1
    }
  else
    KEY_HEX="$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass fd:3 -in "$ENC_KEY_FILE" 3<<<"$INTERACTIVE_PASS" 2>/dev/null | tr -d '[:space:]')" || {
      INTERACTIVE_PASS=""
      echo "Error: Could not decrypt master key (wrong passphrase?). Nothing was changed." >&2
      exit 1
    }
    INTERACTIVE_PASS=""
  fi
  if [[ ! "$KEY_HEX" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "Error: Decrypted master key is invalid (expected 64 hex chars). Nothing was changed." >&2
    exit 1
  fi
fi

if [[ "$SKIP_KEY" -eq 0 && ! -f "$ENC_KEY_FILE" ]]; then
  echo "Warning: This backup has no master key (it was made with --no-key). Its SimpleFIN connection tokens can only be read with the key that was in use when it was made. If this machine's key is different, you will have to reconnect SimpleFIN after the restore." >&2
fi

# -----------------------------------------------------------------------------
# Confirmation Prompt
# -----------------------------------------------------------------------------
if [[ -n "$VOLUME" ]]; then
  echo "Target volume: $VOLUME"
else
  echo "Target data directory: $DATA_DIR"
fi
if [[ -f "$STAGE_DIR/manifest.json" ]]; then
  echo "Backup manifest:"
  cat "$STAGE_DIR/manifest.json"
fi

if [[ "$ASSUME_YES" -ne 1 ]]; then
  read -r -p "Proceed with restore? Existing finance.db will be backed up first. [y/N] " REPLY
  if [[ ! "$REPLY" =~ ^[Yy]$ ]]; then
    echo "Restore cancelled."
    exit 0
  fi
fi

# -----------------------------------------------------------------------------
# Volume Restore (all inside one throwaway container, running as the app's user)
# -----------------------------------------------------------------------------
if [[ -n "$VOLUME" ]]; then
  RUNNING="$("$ENGINE" ps -q --filter "volume=$VOLUME")"
  if [[ -n "$RUNNING" && "$FORCE_RUNNING" -ne 1 ]]; then
    echo "Error: a running container is using volume $VOLUME. Stop it first (e.g. $(basename "$ENGINE") stop personal-finance). Nothing was changed." >&2
    exit 1
  fi
  mkdir "$STAGE_DIR/install"
  cp "$STAGED_DB" "$STAGE_DIR/install/finance.db"
  if [[ -n "$KEY_HEX" ]]; then printf '%s' "$KEY_HEX" > "$STAGE_DIR/install/.master.key"; fi
  # Everything is copied into the volume and the current data saved before anything is replaced.
  INSTALL_SCRIPT='
    set -eu
    umask 077
    cd /data
    rm -rf .restore
    mkdir .restore
    trap "rm -rf /data/.restore" EXIT
    tar -xf - -C .restore
    test -s .restore/finance.db
    if [ -f finance.db ]; then
      bak="finance.db.pre-restore-$1.bak"
      if ! node --no-warnings -e "
        const { DatabaseSync } = require(\"node:sqlite\");
        new DatabaseSync(\"finance.db\").prepare(\"VACUUM INTO ?\").run(process.argv[1]);
      " "$bak"; then
        # A damaged database cannot be snapshotted; keep its raw files.
        rm -f "$bak"
        cp finance.db "$bak"
        if [ -f finance.db-wal ]; then cp finance.db-wal "$bak-wal"; fi
      fi
      echo "Saved pre-restore safety backup in the volume: $bak"
    fi
    if [ -f .restore/.master.key ] && [ -f .master.key ]; then
      cp .master.key ".master.key.pre-restore-$1.bak"
    fi
    rm -f finance.db-wal finance.db-shm
    mv -f .restore/finance.db finance.db
    if [ -f .restore/.master.key ]; then mv -f .restore/.master.key .master.key; fi
  '
  if ! COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$STAGE_DIR/install" . \
      | in_volume sh -c "$INSTALL_SCRIPT" restore "$(date +%Y%m%d-%H%M%S)"; then
    echo "Error: restore failed; see the message above." >&2
    exit 1
  fi
  printf '\nRestore complete! Start the app again (e.g. %s start personal-finance).\n' "$(basename "$ENGINE")"
  exit 0
fi

# -----------------------------------------------------------------------------
# Pre-Restore Safety Backup & Database Install
# -----------------------------------------------------------------------------
# Is the server running? Prefer "does any process have this finance.db open" (lsof), which
# cannot match this script's own command line; fall back to a pgrep that skips shells/tools.
server_running() {
  if command -v lsof >/dev/null 2>&1; then
    [[ -f "$DATA_DIR/finance.db" ]] && lsof -t "$DATA_DIR/finance.db" >/dev/null 2>&1
    return
  fi
  command -v pgrep >/dev/null 2>&1 || return 1
  local pid args
  for pid in $(pgrep -f "dist/server\.mjs" 2>/dev/null); do
    [[ "$pid" == "$$" || "$pid" == "$PPID" ]] && continue
    args="$(ps -o args= -p "$pid" 2>/dev/null || true)"
    case "$args" in
      *node*dist/server.mjs*) [[ "$args" =~ ^(/[^ ]*/)?(ba|z|da|k)?sh[[:space:]] ]] || return 0 ;;
    esac
  done
  return 1
}

if server_running; then
  echo "Warning: the personal-finance MCP server appears to be running. Stop it (MCP Servers settings) and re-run the restore; replacing the database underneath it can corrupt data." >&2
  if [[ "$ASSUME_YES" -eq 1 && "$FORCE_RUNNING" -ne 1 ]]; then
    echo "Aborting: refusing to restore non-interactively while the server is running. Stop it, or re-run with --force." >&2
    exit 1
  elif [[ "$FORCE_RUNNING" -ne 1 ]]; then
    read -r -p "Continue anyway? [y/N] " REPLY2
    if [[ ! "$REPLY2" =~ ^[Yy]$ ]]; then
      echo "Restore cancelled."
      exit 1
    fi
  fi
fi

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
TARGET_DB="$DATA_DIR/finance.db"

if [[ -f "$TARGET_DB" ]]; then
  SAFETY_BAK="$DATA_DIR/finance.db.pre-restore-${TIMESTAMP}.bak"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      db.prepare("VACUUM INTO ?").run(process.argv[2]);
      db.close();
    ' "$TARGET_DB" "$SAFETY_BAK"
  elif command -v sqlite3 >/dev/null 2>&1; then
    ESCAPED_SAFETY_BAK="${SAFETY_BAK//\'/\'\'}"
    sqlite3 "$TARGET_DB" ".backup '$ESCAPED_SAFETY_BAK'"
  fi
  chmod 600 "$SAFETY_BAK"
  echo "Saved pre-restore safety backup: $SAFETY_BAK"
fi

# -----------------------------------------------------------------------------
# Master Key Restore (saved BEFORE the database is replaced)
# -----------------------------------------------------------------------------
# If the key cannot be saved, the script stops here with the old database and old key untouched.
# If installing the database then fails, rollback_key puts the previous key back, so the existing
# database still opens. The pre-restore copies of the old keys are always kept.
KEYFILE_PATH="$DATA_DIR/.master.key"
KEY_MODE="none"          # where the new key went: none | keyfile | keychain (used by rollback_key)
OLD_KEYFILE_BAK=""       # keyfile mode: copy of the previous keyfile, if there was one
OLD_KEYCHAIN_KEY=""      # keychain mode: previous Keychain key, if there was one
HAD_OLD_KEYFILE=0        # keychain mode: a keyfile exists and must be removed after the swap

# Keys go to `security -i` on stdin, never in an argument list that other processes can read.
keychain_set_key() {
  local account="$1" key="$2"
  printf 'add-generic-password -U -s %s -a %s -w %s\n' "$KEYCHAIN_SERVICE" "$account" "$key" | security -i
}
# Keep a previous key under a dated Keychain account so the pre-restore safety backup of
# finance.db can still decrypt its SimpleFIN tokens (never a plaintext file beside the database).
stash_key_in_keychain() {
  local account="$1" key="$2"
  keychain_set_key "$account" "$key"
  echo "Saved previous master key in Keychain: service $KEYCHAIN_SERVICE, account $account"
  echo "  (read it with: security find-generic-password -s $KEYCHAIN_SERVICE -a $account -w)"
}
rollback_key() {
  case "$KEY_MODE" in
    keyfile)
      if [[ -n "$OLD_KEYFILE_BAK" ]]; then cp -p "$OLD_KEYFILE_BAK" "$KEYFILE_PATH"; else rm -f "$KEYFILE_PATH"; fi ;;
    keychain)
      if [[ -n "$OLD_KEYCHAIN_KEY" ]]; then
        keychain_set_key "$KEYCHAIN_ACCOUNT" "$OLD_KEYCHAIN_KEY"
      else
        security delete-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" >/dev/null 2>&1
      fi ;;
  esac
}

# The app never reads the Keychain for a data directory under the OS temp directory (it uses the
# keyfile there), so a Keychain restore into one would leave the key where the app does not look.
is_temp_dir() {
  local dir tmp
  dir="$(cd "$1" 2>/dev/null && pwd -P)" || dir="$1"
  for tmp in /tmp /private/tmp "${TMPDIR:-}"; do
    [[ -n "$tmp" ]] || continue
    [[ "$1" == "$tmp" || "$1" == "$tmp"/* ]] && return 0
    tmp="$(cd "$tmp" 2>/dev/null && pwd -P)" || continue
    [[ "$dir" == "$tmp" || "$dir" == "$tmp"/* ]] && return 0
  done
  [[ "$dir" =~ ^(/private)?/var/folders/[^/]+/[^/]+/T(/|$) ]]
}
if is_temp_dir "$DATA_DIR"; then USE_KEYFILE=1; fi

if [[ -n "$KEY_HEX" ]]; then
  if [[ "$USE_KEYFILE" -eq 1 || "$(uname -s)" != "Darwin" ]] || ! command -v security >/dev/null 2>&1; then
    if [[ -f "$KEYFILE_PATH" ]]; then
      # Keyfile mode has no Keychain to stash into; keep the old key beside the new one, 0600.
      OLD_KEYFILE_BAK="${KEYFILE_PATH}.pre-restore-${TIMESTAMP}.bak"
      cp -p "$KEYFILE_PATH" "$OLD_KEYFILE_BAK"
      chmod 600 "$OLD_KEYFILE_BAK"
    fi
    KEY_MODE="keyfile"
    printf '%s' "$KEY_HEX" > "$KEYFILE_PATH"
    chmod 600 "$KEYFILE_PATH"
    echo "Restored master key to keyfile: $KEYFILE_PATH"
  else
    OLD_KEYCHAIN_KEY="$(security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ -n "$OLD_KEYCHAIN_KEY" && ! "$OLD_KEYCHAIN_KEY" =~ ^[0-9a-fA-F]{64}$ ]]; then
      echo "Warning: Existing Keychain entry for $KEYCHAIN_SERVICE is not a 64-char hex key; skipping Keychain stash." >&2
      OLD_KEYCHAIN_KEY=""
    fi
    if [[ -n "$OLD_KEYCHAIN_KEY" && "$OLD_KEYCHAIN_KEY" != "$KEY_HEX" ]]; then
      stash_key_in_keychain "${KEYCHAIN_ACCOUNT}-pre-restore-${TIMESTAMP}" "$OLD_KEYCHAIN_KEY"
    fi
    if [[ -f "$KEYFILE_PATH" ]]; then
      # The keyfile takes precedence over Keychain at startup, so it is removed after the database
      # swap (until then the old database still opens with it); stash its key in Keychain now.
      HAD_OLD_KEYFILE=1
      OLD_FILE_KEY="$(tr -d '[:space:]' < "$KEYFILE_PATH")"
      if [[ -n "$OLD_FILE_KEY" && "$OLD_FILE_KEY" != "$KEY_HEX" ]]; then
        if [[ "$OLD_FILE_KEY" =~ ^[0-9a-fA-F]{64}$ ]]; then
          stash_key_in_keychain "${KEYCHAIN_ACCOUNT}-pre-restore-${TIMESTAMP}-keyfile" "$OLD_FILE_KEY"
        else
          OLD_KEYFILE_BAK="${KEYFILE_PATH}.pre-restore-${TIMESTAMP}.bak"
          cp -p "$KEYFILE_PATH" "$OLD_KEYFILE_BAK"
          chmod 600 "$OLD_KEYFILE_BAK"
          echo "Warning: Existing keyfile is not a 64-char hex key; saved raw backup to $OLD_KEYFILE_BAK instead of Keychain." >&2
        fi
      fi
      OLD_FILE_KEY=""
    fi
    KEY_MODE="keychain"
    keychain_set_key "$KEYCHAIN_ACCOUNT" "$KEY_HEX"
    echo "Restored master key to macOS Keychain ($KEYCHAIN_SERVICE)."
  fi
elif [[ "$SKIP_KEY" -eq 0 ]]; then
  echo "Note: Archive does not contain master.key.enc; existing key left unchanged."
fi

# -----------------------------------------------------------------------------
# Database Install (copy beside the target, then rename, so the old database is never half-written)
# -----------------------------------------------------------------------------
swap_db() {
  local tmp="${TARGET_DB}.restoring"
  cp "$STAGED_DB" "$tmp" && chmod 600 "$tmp" \
    && rm -f "$DATA_DIR/finance.db-wal" "$DATA_DIR/finance.db-shm" \
    && mv -f "$tmp" "$TARGET_DB"
}
if ! swap_db; then
  rm -f "${TARGET_DB}.restoring"
  echo "Error: could not install the restored database; putting the previous master key back." >&2
  rollback_key || echo "Error: could not put the previous master key back. Pre-restore copies of it were kept (see messages above)." >&2
  exit 1
fi
OLD_KEYCHAIN_KEY=""
echo "Restored database: $TARGET_DB"
if [[ "$KEY_MODE" == "keychain" && "$HAD_OLD_KEYFILE" -eq 1 ]]; then
  rm -f "$KEYFILE_PATH"
fi

cat <<EOF

Restore complete!
Next steps:
  1. Restart the Personal Finance container (or server) to load the restored database.
  2. On a brand-new machine, ensure the plugin repo is cloned and built:
     npm install && npm run build
EOF
