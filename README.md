# Personal Finance

Self-host a personal finance dashboard for accounts, transactions, bills, budgets and investments. Run the web app in a container and install it on your phone or desktop as a PWA. Optional remote MCP access lets an assistant query your data and preview edits.

The app starts with synthetic demo data. You can import statements, add manual accounts or connect [SimpleFIN Bridge](https://beta-bridge.simplefin.org) for read-only bank access. The app cannot transfer money.

## Container quick start

Use a private LAN or VPN. **Restrict access to yourself until you enroll the first owner passkey.** Anyone who can reach the initial setup page can claim ownership. Keep the service off the public internet.

From a checkout with the committed `dist/` files, run the following commands with Podman (keep `--format docker` on `podman build` so the container `HEALTHCHECK` metadata is preserved). Prebuilt images are also published to the [GitHub Container Registry](https://github.com/dustinhess/personal-finance/pkgs/container/personal-finance) (`ghcr.io/dustinhess/personal-finance:latest`). Set `TZ` to your local time zone so evening transactions and report boundaries use your calendar.

```bash
podman build --format docker --file Containerfile --tag personal-finance .
podman volume create finance-data
podman run --detach --name personal-finance \
  --publish 127.0.0.1:3847:3847 \
  --volume finance-data:/data \
  --env TZ=America/Chicago \
  --env PF_ORIGIN=http://localhost:3847 \
  personal-finance
curl --fail --retry 5 --retry-connrefused http://127.0.0.1:3847/healthz
```

Open [localhost](http://localhost:3847) on the same machine and create your passkey. For phone or network access, choose your permanent HTTPS hostname **before enrollment**, set `PF_ORIGIN` to that origin and proxy it to the loopback port. Passkeys are tied to the relying party domain. See [self-hosting settings](#self-hosting-container--mobile-pwa) and [AI & MCP setup](#ai--mcp-setup).

> [!IMPORTANT]
> **Use HTTPS with a reverse proxy (Caddy recommended) for phone or LAN/VPN access.** WebAuthn passkeys and mobile Home Screen PWA installs require HTTPS on the exact hostname configured in `PF_ORIGIN`, and passkeys are bound to that domain—so configure HTTPS *before* enrolling your first passkey.

Reuse the named volume whenever you replace the container. It holds the SQLite database, passkeys, settings, logs and master key. A bind mount must be writable by the container user (UID 1000 inside the container). To update later, pull the new image and recreate or restart the container. A healthy response confirms the HTTP process is serving requests. Check the dashboard separately for connection errors and balance freshness.

### HTTPS reverse proxy (Caddy)

Keep the container bound to loopback (`--publish 127.0.0.1:3847:3847` with `--env PF_ORIGIN=https://finance.example.org`) and terminate TLS in [Caddy](https://caddyserver.com):

```caddyfile
finance.example.org {
  # For a private LAN/VPN hostname without opening ports 80/443 to the internet,
  # use a DNS-01 TLS plugin (e.g., Cloudflare/Route53) or `tls internal`.
  tls {
    dns cloudflare {env.CF_API_TOKEN}
  }

  reverse_proxy 127.0.0.1:3847
}
```

- **DNS:** Point `finance.example.org` at your proxy host via local/split-horizon DNS or your VPN (e.g., Tailscale).
- **Query strings in logs:** Avoid logging full request URLs or query strings at the proxy because one-time passkey invites use `/?enroll=<token>`.
- **Enrollment:** Set `PF_ORIGIN` to the final HTTPS URL *before* enrolling your first owner passkey, because passkeys are bound to the domain (`PF_RP_ID`).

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
- **SimpleFIN Management & Auto-Sync**: Access connections, account visibility, and direct SimpleFIN Bridge account links from the top-right **Manage Accounts** / **Connect SimpleFIN** button, with configurable sync windows and daily or weekly automatic syncing.
- **Optional Manual & Statement Import Fallback**: Track off-platform assets or import `.csv` / `.ofx` / `.qfx` / `.qbo` / text-based `.pdf` statements (including summary-only retirement statements, which update the balance and list the funds invested in) anytime. Every import shows a preview (new vs. already-present rows, statement balance) before anything is saved. PDFs are read locally; scanned or image-only PDFs are rejected.
- **Instant Demo Mode**: Sample bank accounts, brokerage holdings, historical snapshots, and 90 days of transactions isolated from your live data.

## Connecting SimpleFIN Bridge

1. Sign up at [SimpleFIN Bridge](https://beta-bridge.simplefin.org) (~$1.50/month) and link your banks, credit cards, and investment accounts.
2. In SimpleFIN Bridge, go to **Apps → New Connection**, create a connection for **Personal Finance**, and copy the one-time **Setup Token**.
3. Open the web app as an owner, click **Connect SimpleFIN** in the top-right header, paste the Setup Token, and click **Claim Token & Sync Accounts**.

## Security & Privacy

- **Strictly Read-Only**: SimpleFIN Bridge and this app cannot transfer money or modify bank accounts.
- **Storage** — The app encrypts the SimpleFIN Access URL with AES-256-GCM using `/data/.master.key`. Financial records in SQLite are readable by anyone with file access. Protect the entire data volume and backups.
- **AI access** — Leave `PF_MCP_TOKEN` unset to keep the HTTP MCP endpoint unconfigured. Even when set, `/mcp` stays **disabled by default** until an owner chooses **Read-only** or **Read / Write** under **Access → MCP access**. Treat an enabled bearer token as access to your financial records. In **Read-only** mode, remote clients can read data and preview edits; in **Read / Write** mode, they can apply confirmed assistant edits (`previewId` + `confirm: true`) without an in-app prompt, while `app_*` admin/sync/passkey tools remain blocked.
- **Privacy** — Share only synthetic examples in issues and pull requests. Keep statements, exports, backups, debug logs, enrollment links, screenshots of live data and credentials out of Git. Avoid logging URL query strings at the reverse proxy because invitation URLs contain one-time tokens.

## Financial accuracy checks

Run `npm test` (type checks, builds `dist/`, then runs the unit, browser and end-to-end tests; needs Chrome) from the project directory with Node.js 22.13 or later, Bash, tar and OpenSSL with PBKDF2 support. The tests use temporary SQLite databases, disposable keys and simulated SimpleFIN responses. The backup test restores into a temporary directory. The end-to-end tests in `tests/e2e/` drive the real server and dashboard on demo data in light and dark mode. Run `node scripts/categorizer/eval.mjs` separately to measure categorization accuracy.

The regression suite compares dashboard, AI tool and CSV totals for a 10,001-transaction history. It also checks transfers, pending charges, duplicate accounts, statement imports, splits, refunds, budgets, recurring bills, Safe to Pay, investment performance and backup recovery.

- The overview uses the household's last 30 days of net spending to estimate cash runway. Account and date filters apply to the Spending view. Current periods run through today. Explicit date ranges include both endpoints.
- Dashboard and report totals cover USD accounts. The app retains non-USD records and shows a warning when it omits them. There is no exchange-rate conversion. Historical transactions and snapshots inherit their account's currency.
- Card credits count as assets. Total debt includes all positive card balances. Utilization includes only cards with known limits.
- Net spending can be negative when refunds exceed purchases. Annual budgets offset purchases and refunds across months before applying a zero floor. Category filters show the allocated portion of a split, and the transaction editor retains the full amount.
- Safe to Pay uses the bank's available checking balance when supplied. Otherwise it reserves pending debits through today and shows an alternative estimate if the bank already included them. It reserves unresolved manual bills for three days after their due date. Payment matching uses the account, name, amount and date. Check uncertain matches against the bank before paying.
- Market history estimates how today's holdings would have performed using a common opening date. A non-trading day uses the preceding close. Snapshot changes include deposits and withdrawals. Neither measure isolates your personal investment return.
- Transfer and duplicate detection use heuristics. Review auto-excluded accounts, especially after reconnecting. The app preserves existing category overrides, including overrides created by older versions.
- CSV exports read the filtered transaction history in batches. If the database changes during export, retry after the sync or edit finishes. Text that could be interpreted as a spreadsheet formula gets a leading apostrophe.

## Rebuilding Locally

```bash
npm ci
npm test
```

## Releases

Releases use `YYYY.MM.DD.N` calendar versioning (local date plus a 1-based daily sequence number, e.g., `2026.12.18.1`, `2026.12.18.2`, ..., `2026.12.18.12`).

```bash
# Preview the next release version, files, and git/gh commands without making changes
npm run release -- --dry-run

# Cut a release: bump version files, run npm test, commit, tag, push, and publish on GitHub
npm run release -- --notes '<release notes in Markdown>'
```

Optional flags: `--no-push` (local commit and tag only), `--no-github` (push commit and tag without creating a GitHub release), `--skip-tests` (build and run only the MCP startup check), `--date YYYY.MM.DD`, and `--title <text>`. Without `--notes`, GitHub generates the notes.


## Backup & Restore

Run the scripts from a checkout on a host with access to the data directory. Both honor `--data-dir`, then `PF_DATA_DIR`, then `PERSONAL_FINANCE_DATA_DIR`, then `./data`. For a container, point them at the **host path** of the mounted data directory, stop the container before restoring, use `--keyfile`, and verify the container user (UID 1000) can read the restored files. A database restore also rolls back passkeys, invitations and session settings.

Store backups in a private location. The `.tar.gz` archive is unencrypted, so anyone with access to it can read the financial records in `finance.db` without the backup passphrase. The passphrase protects only the exported master key, which is used to decrypt SimpleFIN credentials.

Run the following command to back up `finance.db` and include an encrypted copy of `.master.key` when present:

```bash
./backup.sh --data-dir /path/to/finance-data
```

To restore from an archive (creates a `.pre-restore-*.bak` safety copy of any existing `finance.db` first):

```bash
./restore.sh ~/Backups/personal-finance/personal-finance-backup-YYYYMMDD-HHMMSS.tar.gz \
  --data-dir /path/to/finance-data --keyfile
```

Run `./backup.sh --help` or `./restore.sh --help` for `--data-dir`, `--out`, `--keyfile`, and `--passphrase-file` options.

## Self-Hosting (Container & Mobile PWA)

> **Network scope:** Self-hosted HTTP/PWA mode is **intended to run on an internal trusted LAN or private VPN (such as Tailscale)** behind HTTPS—do not expose it directly to the public internet.

You can run Personal Finance in a container (see [Containerfile](Containerfile)) to use the dashboard as an iOS, Android, or desktop Home Screen PWA.

- **Image builds:** Tag releases pushed to GitHub build and publish to the [GitHub Container Registry](https://github.com/dustinhess/personal-finance/pkgs/container/personal-finance) (`ghcr.io/dustinhess/personal-finance:latest` and `:<version>`) via `.github/workflows/container.yml`.
- **Environment variables:**
  - `TZ` sets the server calendar for reports and bank timestamps.
  - `PF_DATA_DIR` (default `/data`): directory holding `finance.db` and `.master.key`.
  - `PF_HTTP_HOST` / `PF_HTTP_PORT` (default `0.0.0.0:3847` in container).
  - `PF_ORIGIN`: HTTPS origin on your trusted LAN/VPN (e.g. `https://finance.example.org`).
  - `PF_RP_ID`: WebAuthn Relying Party ID (defaults to `PF_ORIGIN` hostname).
  - `PF_SESSION_DAYS` (default `90`): rolling session cookie lifetime.
  - `PF_SESSION_SECRET`: optional HMAC-SHA256 signing secret (otherwise persisted in SQLite `settings`).
  - `PF_MCP_TOKEN`: bearer token enabling stateless Streamable HTTP MCP at `/mcp`.
- **Passkeys & sharing:** On first start with zero passkeys, open `PF_ORIGIN` on your trusted LAN to go straight to the passkey setup screen and enroll the `owner` passkey (any password manager, device passkey, or hardware security key). Public registration locks automatically immediately afterward (atomically, so only the first enrollment succeeds). From **Access** in the header, owners can generate **one-time-use enrollment URLs** (`/?enroll=<token>`, hashed in SQLite and expiring after 1 hour, 24 hours, or 7 days) assigned either **Owner (full access)** or **Read-only** rights. Read-only passkeys can view accounts, transactions, investments, budgets, and reports, while all mutating API tools and passkey management are blocked server-side. Deleting a passkey immediately invalidates its active sessions (the last remaining owner passkey cannot be deleted). Run `node dist/server.mjs --reset-passkeys --data-dir=/data` inside the container to revoke all passkeys, sessions and outstanding invites. Restrict access first, then enroll a new owner immediately.
- **Remote AI access:** Remote `/mcp` access is disabled by default even when `PF_MCP_TOKEN` is set; an owner can set it to **Disabled**, **Read-only**, or **Read / Write** under **Access → MCP access**. See [AI & MCP Setup](#ai--mcp-setup) below to connect any AI assistant.

The server checks for due syncs at startup and hourly. For a one-off check, `node dist/server.mjs --sync-if-due` exits nonzero if a due sync fails or credentials are unreadable while sync is enabled. HTTP and maintenance modes take precedence over remote client settings.

See [HTTPS reverse proxy (Caddy)](#https-reverse-proxy-caddy) above for the TLS reverse proxy configuration.

## AI & MCP Setup

Connect any MCP-compatible AI assistant to your running container in three steps:

1. Start the container with `--env PF_MCP_TOKEN=<secret>` (generate one with `openssl rand -hex 32`).
2. In the web app, open **Access** and set **Remote MCP access** to **Read-only** (queries and edit previews) or **Read / Write** (allows confirmed assistant edits; `app_*` admin, syncing, and passkey tools remain blocked).
3. Add the server URL and bearer token to your MCP client config:

```json
{
  "mcpServers": {
    "personal-finance": {
      "url": "https://finance.example.org/mcp",
      "headers": {
        "Authorization": "Bearer <PF_MCP_TOKEN>"
      }
    }
  }
}
```

### Example workflows

- **Categorize `Other` transactions by merchant** (Read / Write):
  > "Review my transactions stuck in Other from the last 90 days, group them by merchant, and propose categories from my category list. Preview the approved changes and save merchant rules so future syncs categorize them automatically."

  The assistant calls `list_uncategorized`, `list_categories`, and `categorize_merchants` (which previews changes via `previewId` before applying with `confirm: true`). For a structured batch-review workflow, see the bundled [`skills/ai-categorize/SKILL.md`](skills/ai-categorize/SKILL.md) skill.
- **Spending, budgets & Safe to Pay Q&A** (Read-only):
  > "Compare my spending this month to last month by category and flag anything over budget."
  > "What is my Safe to Pay balance after upcoming bills through payday?"
- **Subscriptions & upcoming bills** (Read-only):
  > "List my active recurring subscriptions, any recent price increases, and what's due in the next 30 days."
- **Tagging, notes & budget updates** (Read / Write):
  > "Tag all transactions from my trip last week as `#vacation` and raise my monthly Groceries budget to $600."

  All write tools generate a preview before applying edits.

<details>
<summary>Alternative: Standalone Skill CLI or Stdio Proxy</summary>

Both the bundled CLI and stdio proxy accept `PF_REMOTE_URL` + `PF_MCP_TOKEN` environment variables, or a mode-`0600` `~/.config/personal-finance/remote.json` file:

```bash
(
umask 077
mkdir -p ~/.config/personal-finance
set -C
cat <<'EOF' > ~/.config/personal-finance/remote.json
{ "url": "https://finance.example.org", "token": "<PF_MCP_TOKEN>" }
EOF
)
```

Both refuse to read a `remote.json` that is group- or world-readable.

- **Standalone Skill CLI** (`skills/personal-finance/`, Node.js 22+, zero dependencies):
  ```bash
  mkdir -p ~/.agents/skills
  ln -s /path/to/personal-finance/skills/personal-finance ~/.agents/skills/personal-finance
  node ~/.agents/skills/personal-finance/scripts/pf.mjs health
  node ~/.agents/skills/personal-finance/scripts/pf.mjs tools
  node ~/.agents/skills/personal-finance/scripts/pf.mjs call get_accounts_overview '{}'
  ```
  Use `tools --schema <name>` to inspect input schemas or `call <name> '<json>' --text` for plain text.

- **Stdio MCP proxy** (for clients that only support stdio):
  ```bash
  node /path/to/personal-finance/dist/server.mjs --remote-url=https://finance.example.org
  ```

</details>

