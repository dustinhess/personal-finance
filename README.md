# Personal Finance

A self-hosted personal finance dashboard for accounts, net worth, transactions, bills, budgets and investments. It runs as one container, and you use it from any browser or install it on your phone or desktop as an app (PWA). Your data stays in a SQLite file on a volume you control.

- **Try it first:** it starts with synthetic demo data, so you can look around before connecting anything.
- **Bring your own data:** connect banks through [SimpleFIN Bridge](https://beta-bridge.simplefin.org) (read-only, about $1.50/month), import CSV/OFX/QFX/QBO/PDF statements, or add manual accounts.
- **Optional AI access:** connect an assistant over MCP to ask questions and preview edits. This is off by default.
- **Read-only by design:** the app cannot move money.

![Accounts and net worth, shown with the built-in demo data](assets/screenshots/overview.png)

| Spending and budgets | Recurring bills |
| --- | --- |
| ![Spending breakdown and budgets in dark mode](assets/screenshots/spending.png) | ![Recurring bills](assets/screenshots/bills.png) |

On a phone:

| Accounts | Spending and budgets | Recurring bills |
| :---: | :---: | :---: |
| <img src="assets/screenshots/phone-overview.jpg" width="250" alt="Net worth and account summary on a phone"> | <img src="assets/screenshots/phone-spending.jpg" width="250" alt="Budgets on a phone in dark mode"> | <img src="assets/screenshots/phone-bills.jpg" width="250" alt="Upcoming bills on a phone"> |

> [!WARNING]
> Run it on a private LAN or VPN (for example Tailscale). Do not expose it to the public internet. Whoever first reaches the setup page can claim ownership, so keep access restricted to yourself until you have created your passkey.

## Quick start

You need [Podman](https://podman.io) or Docker (substitute `docker` for `podman` below). The image runs on Intel/AMD and ARM (including Apple silicon).

```bash
podman run --detach --name personal-finance --restart unless-stopped \
  --publish 127.0.0.1:3847:3847 \
  --volume finance-data:/data \
  --env TZ=America/Chicago \
  --env PF_ORIGIN=http://localhost:3847 \
  ghcr.io/dustinhess/personal-finance:latest
```

Change `TZ` to [your time zone](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones) so reports and evening transactions fall on the right day. The `finance-data` volume is created on first use.

Then:

1. Open <http://localhost:3847> on the same machine and create your **owner passkey** (a password manager, device passkey or hardware key all work). Public sign-up locks as soon as the first passkey exists.
2. Look around the demo data.
3. When you are ready for your own data, choose **Add Accounts** in the header to import statements, add accounts by hand or connect SimpleFIN (see [Using your own data](#using-your-own-data)).
4. To connect an AI assistant, now or later, create a key under **Manage Access** (see [AI assistants](#ai-assistants-optional)). Nothing needs to be set at install time.

> [!IMPORTANT]
> Passkeys are bound to the exact hostname in `PF_ORIGIN`. `http://localhost` is fine for trying it out on one machine, but for phone or network access, **choose your permanent HTTPS hostname first** and enroll your passkey there. See [Phone and network access](#phone-and-network-access-https). Changing the hostname later means resetting passkeys.

To build the image yourself instead, clone the repository (the built `dist/` is committed, so Node.js is not needed) and run:

```bash
podman build --no-cache --format docker --file Containerfile --tag personal-finance .
```

Then use `personal-finance` in place of the `ghcr.io/...` image name above.

### Updating

Pull the new image and recreate the container with the same `finance-data` volume. The volume holds the database, passkeys, settings, logs and master key, so keep it when you replace the container.

```bash
podman pull ghcr.io/dustinhess/personal-finance:latest
podman rm --force personal-finance
# then repeat the `podman run` command from the quick start
```

### Health checks

The runtime uses Debian 13 (Trixie) and runs as UID/GID 1000. The build applies available Debian updates, then copies Node, its libraries, timezone data, package records and the shell tools needed for volume backups into a minimal image. It omits npm, Yarn, APT and the system SQLite library.

The image defines a health check that polls `/healthz` every 30 seconds using Node. Podman keeps it only for images built in Docker format, which the published image and the `--format docker` build above both are. To be sure it applies (or to tune it), pass the check explicitly:

```bash
podman run --detach --name personal-finance --restart unless-stopped \
  --publish 127.0.0.1:3847:3847 \
  --volume finance-data:/data \
  --env TZ=America/Chicago \
  --env PF_ORIGIN=http://localhost:3847 \
  --health-cmd "node -e \"fetch('http://127.0.0.1:3847/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
  --health-interval 30s --health-timeout 5s --health-retries 3 --health-start-period 10s \
  ghcr.io/dustinhess/personal-finance:latest
```

See the result with `podman ps` (the status column shows `healthy` or `unhealthy`), `podman healthcheck run personal-finance` (exit code 0 means healthy) or `podman inspect --format '{{.State.Health.Status}}' personal-finance`.

For a more locked-down container, you can also pass `--read-only --tmpfs /tmp:rw,noexec,nosuid --cap-drop=ALL --security-opt=no-new-privileges:true` (the app only needs write access to `/data` and `/tmp`).

`/healthz` only confirms the server is responding. Check the dashboard for sync errors and balance freshness.

To run it as a systemd service, save this as `~/.config/containers/systemd/personal-finance.container` (rootless) and run `systemctl --user daemon-reload && systemctl --user start personal-finance`:

```ini
[Unit]
Description=Personal Finance

[Container]
ContainerName=personal-finance
Image=ghcr.io/dustinhess/personal-finance:latest
PublishPort=127.0.0.1:3847:3847
Volume=finance-data:/data
Environment=TZ=America/Chicago
Environment=PF_ORIGIN=http://localhost:3847
HealthCmd=node -e "fetch('http://127.0.0.1:3847/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
HealthInterval=30s
HealthTimeout=5s
HealthRetries=3
HealthStartPeriod=10s
# Restart the container if it stays unhealthy.
HealthOnFailure=restart
AutoUpdate=registry

[Service]
Restart=always

[Install]
WantedBy=default.target
```

## Using your own data

### Connect banks with SimpleFIN Bridge

1. Sign up at [SimpleFIN Bridge](https://beta-bridge.simplefin.org) and link your banks, cards and investment accounts.
2. In SimpleFIN Bridge, open **Apps → New Connection**, create a connection for **Personal Finance** and copy the one-time **Setup Token**.
3. In the app, click **Add Accounts** (or **Manage Accounts**) in the header, paste the token and choose **Claim Token & Sync Accounts**. Switching from demo to live data keeps the two separate.

The app then syncs daily or weekly (configurable under **Manage Accounts**). The SimpleFIN access URL is encrypted at rest with a master key stored in the data volume.

### Import statements or add manual accounts

You can skip SimpleFIN entirely. Choose **Add Accounts** (**Manage Accounts** once you have data), add an account, then import `.csv`, `.ofx`, `.qfx`, `.qbo` or text-based `.pdf` statements (scanned PDFs are rejected) and see a preview of new versus existing rows before anything is saved. Manual accounts cover assets that no bank feed reaches.

## Phone and network access (HTTPS)

Phones need HTTPS for passkeys and for installing the Home Screen app. Keep the container bound to loopback, choose one permanent HTTPS address, set `PF_ORIGIN` to it, and create your passkey there. Opening the app at any other address will not sign you in.

**With Tailscale** (no domain or certificate to manage): with [MagicDNS and HTTPS certificates](https://tailscale.com/kb/1153/enabling-https) enabled for your tailnet, run this on the host:

```bash
tailscale serve --bg 3847
```

It prints an address like `https://myhost.example-tailnet.ts.net`, reachable only from your tailnet. Recreate the container with `--env PF_ORIGIN=<that address>`. Use `serve`, not `funnel`, which would publish the app to the internet.

**With your own reverse proxy**, set `PF_ORIGIN` to its URL (for example `https://finance.example.org`). With [Caddy](https://caddyserver.com) on the same host:

```caddyfile
finance.example.org {
  # A certificate from Caddy's own local authority. Each device must trust
  # Caddy's root certificate before passkeys will work.
  tls internal

  reverse_proxy 127.0.0.1:3847
}
```

For a publicly trusted certificate without opening ports 80/443, use a DNS-01 challenge instead. That needs a [Caddy build with your DNS provider's plugin](https://caddyserver.com/download); stock Caddy does not include one.

- **DNS:** point the hostname at the proxy host with local DNS or your VPN.
- **Logs:** new one-time invites use `/#enroll=<token>`. The browser removes the fragment and submits the token in a POST body. Keep query strings and request bodies out of proxy logs. Previously issued query-string invites still work until used, revoked or expired.
- **Passkey domain:** `PF_RP_ID` defaults to the `PF_ORIGIN` hostname. Set it only if you know you need a parent domain.

### Install it as an app

Open your address and sign in, then:

- **iPhone or iPad:** in Safari, tap **Share**, then **Add to Home Screen**.
- **Android:** in Chrome, open the **⋮** menu, then tap **Add to home screen** and **Install**.
- **Desktop:** in Chrome or Edge, click the install icon in the address bar. In Safari on a Mac, choose **File → Add to Dock**.

## Settings

Set these with `--env` on `podman run`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TZ` | container UTC | Time zone for reports and bank timestamps. |
| `PF_ORIGIN` | none | The URL you use in the browser. Required for passkeys. |
| `PF_RP_ID` | `PF_ORIGIN` hostname | WebAuthn relying party ID. |
| `PF_DATA_DIR` | `/data` | Directory holding `finance.db` and `.master.key`. |
| `PF_HTTP_HOST` / `PF_HTTP_PORT` | `0.0.0.0` / `3847` | Listen address inside the container. |
| `PF_SESSION_DAYS` | `30` | Rolling session lifetime in days (1–365). Sessions stop refreshing while idle-locked and expire after an absolute cap of 90 days or `3× PF_SESSION_DAYS`, whichever is longer. Shortening it also caps existing cookies from their last issuance. |
| `PF_SESSION_SECRET` | generated | Optional session signing secret (must be at least 16 characters; shorter values prevent startup). Otherwise one is stored in SQLite. |
| `PF_TRUST_PROXY` | off | Set to `1` only when a single trusted reverse proxy appends `X-Forwarded-For`, so per-IP rate limits use the rightmost forwarded client address instead of the proxy's. The header is ignored otherwise. |

A bind mount instead of a named volume must be writable by the container user (UID 1000).

### Passkeys and sharing

Under **Manage Access → People Access** in the header, owners can create one-time enrollment links (valid for 1 hour, 24 hours or 7 days) that grant **Owner** or **Read-only** rights. Read-only users can view data but cannot change anything. **Remove** on a passkey ends its sessions and revokes the MCP keys it created, **Revoke** cancels a link that has not been used, and both ask for a second tap. The last owner passkey cannot be removed. To add a passkey for yourself, choose **Add passkey on this device**.

**Require passkey verification at sign-in (off by default).** In **Manage Access → Sign-in security**, owners can require all passkeys to report user verification during registration and sign-in. Turning this on or off requires proof from your current passkey, and when it is on, creating owner invites, adding an owner passkey, creating or rotating Read / Write MCP keys, and removing owner passkeys also require recent passkey confirmation. Existing sessions stay signed in. Earlier versions’ retired verification setting is ignored. Check that everyone has a compatible passkey before enabling it, including read-only users.

**Lock when idle (30 minutes by default).** Owners can select 5, 15 or 30 minutes, or Off. Upgrades preserve saved choices, including Off. The server blocks dashboard data and `/app` when the session locks, and stops refreshing the session cookie until unlocked. Unlocking restores your place. Taps, typing and scrolling postpone the lock. Background refreshes do not. The lock covers both roles and leaves MCP clients unaffected.

Choosing, changing or turning off a lock time and unlocking all require a verified passkey, even when sign-in verification is off. The passkey provider decides whether to prompt for a fingerprint, face or PIN. An unlocked password manager may report verification without another prompt. If your passkey cannot unlock the dashboard and sign-in verification is off, sign out and sign back in.

If you lose access to a compatible passkey, run this on the host to turn off the extra sign-in requirement while keeping registered passkeys and the idle lock:

```bash
podman exec personal-finance node dist/server.mjs --disable-user-verification --data-dir=/data
```

Signing out revokes that session on the server, so a copied session cookie stops working too. **Sign out all devices** revokes every session and every MCP key, cancels pending invite links and replaces the session signing key (unless `PF_SESSION_SECRET` sets it). Removing an owner passkey also cancels pending invite links.

### Locked out? Reset sign-in

If you lost every passkey (or want to start sign-in over), run this on the host while the container is running. Use `docker` instead of `podman` if that is what you use, and change `personal-finance` if you named the container differently:

```bash
podman exec personal-finance node dist/server.mjs --reset-passkeys --data-dir=/data
```

- **Removes:** every registered passkey, every pending enrollment link, every MCP key created in the app and every signed-in session on every device (rotating the session signing key unless `PF_SESSION_SECRET` sets it).
- **Keeps:** all your financial data, SimpleFIN connection, budgets and sign-in security settings.
- **No restart needed.** The running server notices straight away.
- **Then:** the server is back in its first-run state, so the next person to open it can create the owner passkey. Open it yourself right away (on a trusted network or `http://localhost:3847`) and create the new owner passkey before anyone else can.

## Backup and restore

Back up the data volume regularly. It holds everything. The two scripts run on your computer and reach the volume through Podman or Docker, so they work on Linux (rootless or not) and on macOS. They need Bash, tar and OpenSSL. Copy them out of the container once (they are also in this repository):

```bash
podman cp personal-finance:/app/backup.sh .
podman cp personal-finance:/app/restore.sh .
```

**Back up** (the app can keep running). You are asked for a passphrase that protects the master key:

```bash
bash backup.sh --volume finance-data
```

The archive is saved under `~/Backups/personal-finance/`.

**Restore** with the app stopped. This replaces the volume's data, including passkeys, invitations and settings, with the backup's. The previous database and key are kept in the volume as `*.pre-restore-*.bak`.

```bash
podman stop personal-finance
bash restore.sh ~/Backups/personal-finance/personal-finance-backup-YYYYMMDD-HHMMSS.tar.gz --volume finance-data
podman start personal-finance
```

With the systemd unit, use `systemctl --user stop personal-finance` and `start` instead. On a new computer, get the script from the app image with `podman run --rm --entrypoint cat ghcr.io/dustinhess/personal-finance:latest /app/restore.sh > restore.sh` (never run a script found inside a backup archive), run the same restore command before starting the app for the first time, then open it at the same address so your passkey still works.

Backups leave out the key that signs sign-in sessions, so everyone signs in again after a restore. The archive is **not encrypted**. Anyone who has it can read your financial records. The passphrase protects only the exported master key. Store backups somewhere private. If you use Docker, replace `podman` with `docker`, and set `PF_ENGINE=docker` if both are installed. If you run the server without a container, or with a bind mount your user can read, pass `--data-dir <dir>` instead of `--volume`. Run either script with `--help` for the other options. On macOS without a container, the master key is kept in the Keychain under the service `personal-finance`; if your key is stored under another name, set `PERSONAL_FINANCE_KEYCHAIN_SERVICE` to it for the server and both scripts.

## Features

### Accounts, Net Worth & Duplicate Protection
- **Accounts & Balances Overview**: Unified Net Worth, Checking, Savings, Credit Cards (with optional utilization tracking), Investments, and Loans grouped by account type and institution, plus an estimated **Liquid Cash runway** (`mo runway`) based on current spending burn rate.
- **Net Worth History Chart**: Interactive `30D / 90D / YTD / 1Y / All` Net Worth history chart with hover crosshair showing Net Worth, Assets, Liabilities, and period change.
- **Duplicate Account Detection & Visibility Controls**: Automatically detects and excludes duplicate accounts synced across multiple logins (such as shared/joint accounts), with inline checkboxes on the Overview and SimpleFIN Management views to include or hide any account.
- **Account Classification Overrides**: Reclassify any SimpleFIN account (Checking, Savings, Credit Card, Investment, Loan) or set a credit limit—preserved across future syncs.

### Investments, Transactions & Spending Breakdown
- **Investments & Holdings**: Automatically parses SimpleFIN `holdings` (ETFs, mutual funds, and brokerage positions) showing symbol, shares, market value, portfolio weight, cost basis, and unrealized gain/loss, with **30D, 60D, 90D, 6M, YTD, 1Y, 3Y, and 5Y** performance tracking (cached 5-year Yahoo Finance closes + recorded snapshots toggle), normalized **S&P 500 (`SPY`)** benchmark overlay, **CAGR**, **Max Drawdown**, **Top Gainer / Laggard** badges, **Asset Allocation** donut chart (`By Ticker` / `By Account Type`), **Dividends & Distributions** summary, per-holding period returns, and position search.
- **Paginated Full-History Transactions**: Syncs both posted and pending transactions (`pending=1`) into local SQLite with **100-per-page server-side pagination** and SQL-backed **filtered totals** (`In / Out / Net`), search, account, category, tag, date, amount, and pending-only filters, **bulk multi-select actions** (categorize, exclude/include, tag), **Split Transactions** across multiple categories, clickable `#tags`, and CSV export.
- **Click-to-Inspect Detail Modals**: Click any transaction, subscription, or saved decision rule anywhere in the app to inspect full details, source card/account attribution, matching transaction history, tags, splits, and notes.
- **Spending Breakdown & Budgets**: Interactive **Spending Donut** chart, period-over-period `%` deltas, **Account** and **custom date range** filters, **Monthly Budgets** with custom category combobox, total budgeted vs. spent summary, and MTD drill-down, **Top Merchants** with share `%`, and CSV export.

### Bills & Recurring Charges
- **Smart Recurring Detection**: Detects recurring subscriptions, multi-plan/price-tier services, known streaming/software subscriptions, and variable monthly utility bills—resolving underlying product/vendor names from source credit card charges while preserving card attribution in the detail modal.
- **Price Increase Alerts & Upcoming Timeline**: Highlights recent bill price hikes in a top alert banner, projects **30D / 60D / 90D** upcoming charges chronologically, and displays both monthly and annualized (`~/yr`) recurring totals.
- **Custom Categories, Search & Filtering**: Search bills, filter by category, and create/assign custom categories inline on both edited and manual bills.
- **Cadence & Price-Trend Indicators**: Displays color-coded frequency badges (**Weekly**, **Biweekly**, **Monthly**, **Annual**), visual price-change badges (`↑ +X%`, `↓ -X%`, `→ 0%`), and separates true historical monthly **Average** from projected **Estimated Monthly** cost.
- **Inactive Subscriptions & Sortable Tables**: Automatically moves subscriptions that have missed about 1.5 billing cycles (45+ days for monthly plans, over a year for annual plans) into an **Inactive Subscriptions** section excluded from active totals, with clickable column sorting on all subscription and decision tables.
- **Decision Rules & Notes**: Dismiss or correct recurring bills with optional editable notes and click-through history in **Decision History & Saved Rules**.

### Customization, Sync & Fallbacks
- **Draggable Navigation Tabs**: Drag and drop the top navigation tabs to reorder your layout; order is persisted locally in SQLite.
- **Phone Layout**: In the installed app on a phone, a bottom bar holds Overview, Transactions, Spending, Bills and More, and **Manage Accounts**, **Manage Access** and the version are in the **⋯** menu next to Sync. Choose **More → Arrange tabs** to reorder them; the first four are in the bar.
- **SimpleFIN Management & Auto-Sync**: Access connections, account visibility, and direct SimpleFIN Bridge account links from the top-right **Add Accounts** / **Manage Accounts** button, with configurable sync windows and daily or weekly automatic syncing.
- **Optional Manual & Statement Import Fallback**: Track off-platform assets or import `.csv` / `.ofx` / `.qfx` / `.qbo` / text-based `.pdf` statements (including summary-only retirement statements, which update the balance and list the funds invested in) anytime. Every import shows a preview (new vs. already-present rows, statement balance) before anything is saved. PDFs are read locally; scanned or image-only PDFs are rejected.
- **Instant Demo Mode**: Sample bank accounts, brokerage holdings, historical snapshots, and 90 days of transactions isolated from your live data.

## Security and privacy

- **Read-only:** SimpleFIN Bridge and this app cannot transfer money or modify bank accounts.
- **Dashboard isolation:** the web dashboard exchanges navigation and access-panel messages only with its same-origin parent. Serve the sign-in page and dashboard through the same HTTPS origin.
- **Storage:** the SimpleFIN access URL is encrypted with AES-256-GCM using `/data/.master.key`. The SQLite records are readable by anyone with file access, so protect the whole data volume and every backup.
- **AI access:** `/mcp` is off until an owner creates a key under **Manage Access → Tool Access**. Each key is shown once, stored only as a hash, is **Read-only** or **Read / Write**, and stops working as soon as you revoke it, remove the passkey that created it or choose **Sign out all devices**. Keys made by earlier versions have no recorded creator, so removing any owner passkey revokes them. After 20 failed attempts from the same IP in a minute, further `/mcp` requests from that IP get `429 Too Many Requests` before any key is checked until the minute passes. Public `/auth/*` endpoints are also rate-limited per IP (60 requests per minute). Treat a key as access to your financial records. Restoring an older backup also restores the keys it held, so check the list afterward.
- **Your own data stays yours:** share only synthetic examples in issues and pull requests. Keep statements, exports, backups, debug logs, enrollment links and screenshots of live data out of Git, and keep query strings out of reverse proxy logs.

## AI assistants (optional)

Any MCP-compatible assistant can query your running server. Everything here is optional.

You do not need to set anything up at install time. Create a key in the app whenever you want to connect an assistant:

1. In the web app, sign in as an owner and open **Manage Access → Tool Access**.
2. Name the key, choose **Read-only** (queries and edit previews) or **Read / Write** (also allows confirmed edits), choose an expiration (30, 90 or 365 days, or **Never**), and select **Create key**. Existing keys and new keys without a selected expiration remain valid until revoked. Admin, sync and passkey tools stay blocked either way.
3. Copy the key or the ready-made client settings. The key is shown only once. To replace it, select **Rotate** and confirm. This invalidates the old key immediately, keeps its name and access level, and restarts its original lifetime. The replacement belongs to the passkey that rotated it. Update the client with the new key.
4. Add the server to your MCP client:

```json
{
  "mcpServers": {
    "personal-finance": {
      "url": "https://finance.example.org/mcp",
      "headers": {
        "Authorization": "Bearer <your key>"
      }
    }
  }
}
```

The same list shows when each key was last used, and **Revoke** cuts it off at once.

Edits are always previewed first (`previewId`) and applied only with `confirm: true`.

Stdio (`node dist/server.mjs`) is trusted local access, like shell access to the host: the server cannot tell a dashboard call from a model call on that transport, so `app_*` admin, sync and import tools stay enabled there and hiding them from the model relies on the MCP Apps host enforcing their `app`-only visibility. For model-only access, use `/mcp` (or the stdio proxy) instead — `app_*` tools are blocked server-side there.

### Example prompts

- **Categorize `Other` transactions** (Read / Write): "Review my transactions stuck in Other from the last 90 days, group them by merchant, propose categories, preview the changes and save merchant rules." The bundled [`skills/ai-categorize/SKILL.md`](skills/ai-categorize/SKILL.md) skill describes the batch-review flow.
- **Spending and budgets** (Read-only): "Compare my spending this month to last month by category and flag anything over budget." or "What is my Safe to Pay balance through payday?"
- **Bills** (Read-only): "List my active subscriptions, any recent price increases and what is due in the next 30 days."
- **Tags and budgets** (Read / Write): "Tag last week's trip transactions `#vacation` and raise my Groceries budget to $600."

<details>
<summary>Alternatives: command-line skill or stdio proxy</summary>

Both use a key from the app: set `PF_REMOTE_URL` plus `PF_MCP_KEY` on the client machine, or a mode-`0600` `~/.config/personal-finance/remote.json` (they refuse group- or world-readable files). Non-loopback `http://` URLs are rejected by default—use `https://`, or set `PF_ALLOW_INSECURE_HTTP=1` to override.

```bash
(
umask 077
mkdir -p ~/.config/personal-finance
set -C
cat <<'EOT' > ~/.config/personal-finance/remote.json
{ "url": "https://finance.example.org", "token": "<your key>" }
EOT
)
```

- **CLI skill** ([`skills/personal-finance`](skills/personal-finance/SKILL.md), Node.js 22+, no dependencies):
  ```bash
  node skills/personal-finance/scripts/pf.mjs health
  node skills/personal-finance/scripts/pf.mjs tools
  node skills/personal-finance/scripts/pf.mjs call get_accounts_overview '{}'
  ```
  Use `tools --schema <name>` for input schemas and `call <name> '<json>' --text` for plain text. To install it as an agent skill, symlink the folder into `~/.agents/skills/`.
- **Stdio proxy** for clients that only speak stdio (needs a checkout with `dist/`, Node.js 22+):
  ```bash
  node dist/server.mjs --remote-url=https://finance.example.org
  ```

</details>

## License and disclaimer

[MIT](LICENSE). This software is provided as is, with no warranty. It is a personal tracking tool, not financial, tax or investment advice, and its figures may be wrong or out of date: check them against your bank. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for building, testing and releasing, and for how the financial calculations behave.
