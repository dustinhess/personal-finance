# Contributing

Use synthetic data only. Never commit real names, account numbers, transactions, tokens, Access URLs or personal paths. Use placeholders like `Alex Doe` and `bridge.example.org`.

## Build and test

Needs Node.js 22.13 or later, Bash, tar, OpenSSL with PBKDF2 support and Google Chrome (`npx playwright install chrome` if missing).

```bash
npm ci
npm test
```

`npm test` type checks, rebuilds `dist/`, then runs the unit, browser and end-to-end tests. Commit the rebuilt `dist/` with any `src/` change, because the container build copies it. See [AGENTS.md](AGENTS.md) for the full workflow, MCP tool limits and end-to-end test conventions. To rerun only the end-to-end tests against an existing build:

```bash
node --test tests/e2e/*.e2e.mjs
```

The tests use temporary SQLite databases, disposable keys and simulated SimpleFIN responses, and the end-to-end tests run on demo data in light and dark mode. Measure categorization accuracy separately with `node scripts/categorizer/eval.mjs`.

To run the server from a checkout without a container:

```bash
PF_ORIGIN=http://localhost:3847 PF_DATA_DIR=./data node dist/server.mjs --http
```

## Dependency updates

Dependabot checks npm monthly, grouping minor and patch updates into one PR and opening major upgrades separately. Security updates run independently. GitHub Actions and Docker checks remain weekly.

CI tests the rebuilt app before checking the committed bundles. If only the bundle check fails on a Dependabot npm PR, the run provides a `dependabot-dist` artifact for seven days. Review the dependency changes first. In a clean checkout of the PR branch updated to the same base as the CI run, stage the patch from that run and compare it with a local build.

```bash
patch_dir=$(mktemp -d)
gh run download RUN_ID -n dependabot-dist -D "$patch_dir"
git apply --cached --include=dist/app.html --include=dist/server.mjs "$patch_dir/dist.patch"
npm ci && npm test
git diff --exit-code -- dist
git diff --cached --stat -- dist
```

Replace `RUN_ID` with the numeric CI run ID. Investigate any mismatch before committing. If the base changed or the patch expired, run `npm ci` and `npm test` on the updated branch and stage the rebuilt bundles locally. Review the staged changes, commit to the PR branch and push. CI checks the result again.

## Releases

Releases use `YYYY.MM.DD.N` calendar versioning (local date plus a 1-based daily sequence number, e.g., `2026.12.18.1`, `2026.12.18.2`, ..., `2026.12.18.12`).

```bash
# Preview the next release version, files, and git/gh commands without making changes
npm run release -- --dry-run

# Cut a release: bump version files, run npm test, commit, tag, push, and publish on GitHub
npm run release -- --notes '<release notes in Markdown>'
```

Optional flags: `--no-push` (local commit and tag only), `--no-github` (push commit and tag without creating a GitHub release), `--skip-tests` (build and run only the MCP startup check), `--date YYYY.MM.DD`, and `--title <text>`. Without `--notes`, GitHub generates the notes.

CI runs CodeQL on JavaScript and TypeScript source for pull requests and pushes to main. Pushing a release tag triggers `.github/workflows/container.yml`, which scans both Linux architectures with Trivy and blocks publication to GitHub Container Registry on high or critical package findings. The release builder refreshes Debian packages before scanning each architecture, then exports per-architecture buildx caches and reuses them (`pull: false`) when pushing so the published image matches the scanned layers.

Two high findings remain visible with temporary exceptions until 2027-01-29 00:00 UTC. [CVE-2026-54369](https://security-tracker.debian.org/tracker/CVE-2026-54369) involves privileged ACL operations. The backup tools run as UID 1000. [CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838) concerns character conversions for a locale absent from the image. `scripts/check-image.mjs` limits each exception to its reviewed Debian package and version and blocks it if Trivy reports a fix or critical severity. Review the Debian advisories before the deadline.

## How the numbers are calculated

The regression suite compares dashboard, AI tool and CSV totals for a 10,001-transaction history. It also checks transfers, pending charges, duplicate accounts, statement imports, splits, refunds, budgets, recurring bills, Safe to Pay, investment performance and backup recovery.

- The overview uses the household's last 30 days of net spending to estimate cash runway. Account and date filters apply to the Spending view. Current periods run through today. Explicit date ranges include both endpoints.
- Dashboard and report totals cover USD accounts. The app retains non-USD records and shows a warning when it omits them. There is no exchange-rate conversion. Historical transactions and snapshots inherit their account's currency.
- Card credits count as assets. Total debt includes all positive card balances. Utilization includes only cards with known limits.
- Net spending can be negative when refunds exceed purchases. Annual budgets offset purchases and refunds across months before applying a zero floor. Category filters show the allocated portion of a split, and the transaction editor retains the full amount.
- Safe to Pay uses the bank's available checking balance when supplied. Otherwise it reserves pending debits through today and shows an alternative estimate if the bank already included them. It reserves unresolved manual bills for three days after their due date. Payment matching uses the account, name, amount and date. Check uncertain matches against the bank before paying.
- Market history estimates how today's holdings would have performed using a common opening date. A non-trading day uses the preceding close. Snapshot changes include deposits and withdrawals. Neither measure isolates your personal investment return.
- Transfer and duplicate detection use heuristics. Review auto-excluded accounts, especially after reconnecting. The app preserves existing category overrides, including overrides created by older versions.
- CSV exports read the filtered transaction history in batches. If the database changes during export, retry after the sync or edit finishes. Text that could be interpreted as a spreadsheet formula gets a leading apostrophe.
