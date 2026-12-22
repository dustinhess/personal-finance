# Personal Finance Plugin Rules

## Post-Change Build & MCP Server Restart

Whenever code, UI, or configuration changes are made to the `personal-finance` plugin:

1. **Run the tests**:
   ```bash
   npm test
   ```
   in `~/.gemini/config/plugins/personal-finance`. This one command type checks, rebuilds `dist/`, then runs unit tests in `tests/*.test.mjs`, Playwright UI tests in `tests/*.browser.mjs` and the end-to-end tests in `tests/e2e/`. Do not commit or push if any test fails.

   **Required before pushing:** The built MCP server must start through `bin/personal-finance-server`, complete the MCP handshake, and answer `tools/list` before and after a supervisor reload on the same connection. `tests/mcp-startup.test.mjs` verifies this with a temporary data directory and disabled network access. A failure blocks the push or release. The release script runs this check even with `--skip-tests`.

2. **Restart the running MCP server**:
   When **not** cutting a release (e.g. the user explicitly asked not to release), restart the `personal-finance_personal-finance` MCP server right after `npm test` so the live host (Antigravity, Codex, or Claude Code) reflects the newest build/configuration. Otherwise, skip this step and restart once after `npm run release` in step 5 so the server reloads only once with the released version:
   ```bash
   npm run restart-mcp
   ```
   (Signals the `bin/mcp-supervisor.mjs` wrapper via `SIGUSR2` to reload `dist/server.mjs` cleanly in place, without needing Antigravity-only env vars.)

   Fallback (if no supervisor is attached yet in Antigravity):
   ```bash
   curl -sf -H "Content-Type: application/json" \
     -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
     -d '{"serverName": "personal-finance_personal-finance"}' \
     "http://${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
   ```

3. **Sandbox & fallback handling**:
   - Try running `npm run restart-mcp` (or the fallback `curl` command) sandboxed first; if blocked by sandbox restrictions, retry with `BypassSandbox: true`.
   - If neither a supervisor nor the Antigravity endpoint is available, notify the user to restart the `personal-finance` server manually from **MCP Servers** settings.

4. **Auto-commit and push to Git**:
   - After rebuilding and passing `npm test` (and restarting the MCP server in step 2 only if skipping a release), automatically stage, commit (with a concise descriptive message), and push the changes in `~/.gemini/config/plugins/personal-finance` to `origin` without asking for further approval (this overrides the global `git-commit-prompt.md` prompt rule for this repository).
   - Run `git add`, `git commit`, and `git push` as **separate, standalone commands**—do not chain them with `&&` or `;`, and do not use command substitutions (`$(...)`), backticks, or heredocs in commit messages (use a plain literal `-m "..."` string). This keeps commands prefix-matchable for **Always Allow** approvals.
   - Keep `git status`, `git diff`, `git add`, and `git commit` **sandboxed** (`BypassSandbox: false`) so local Git operations run without requiring unsandboxed approval.
   - Run `git push` by itself: try sandboxed first; if blocked by sandbox network/SSH restrictions, retry only `git push` with `BypassSandbox: true`.

5. **Cut and publish a release for every commit**:
   - After every commit pushed to `origin/main` (unless the user explicitly asks not to release), automatically cut and publish a `YYYY.MM.DD.N` release without asking for further approval:
     ```bash
     npm run release -- --notes "..."
     ```
   - **Verbose GitHub Release descriptions required:** Always pass `--notes "<markdown>"` instead of relying on bare `--generate-notes`. Include:
     - **Summary / Why:** what changed and why it was made.
     - **Detailed Changes:** bulleted breakdown of user-facing UI, backend/MCP tool, and config changes (referencing affected tabs/features without any personal data).
     - **Verification:** tests added/updated and verification results.
     - Use plain literal quoting (no command substitutions or backticks that break prefix-matching).
   - `scripts/release.mjs` increments the daily sequence number (`YYYY.MM.DD.1`, `YYYY.MM.DD.2`, …, `YYYY.MM.DD.20+`), updates `package.json`, `plugin.json`, `src/version.ts`, and `package-lock.json`, runs `npm test` (rebuilding `dist/`), commits `Release YYYY.MM.DD.N`, creates and pushes the annotated tag, and publishes a GitHub Release via `gh` using the supplied `--notes` (falling back to `--generate-notes` only if omitted).
   - Do **not** cut another release for the `Release YYYY.MM.DD.N` commit itself.
   - Try `npm run release` sandboxed first; if blocked by sandbox restrictions (`.git` lock/fetch, SSH push, or `gh`), retry with `BypassSandbox: true`.
   - After `npm run release` completes, run `npm run restart-mcp` if a supervisor is attached so the live MCP server reflects the released version.

## End-to-End UI Tests

The end-to-end tests are part of `npm test` for all agents (Antigravity, Codex, Claude Code), so CI runs them on every push to `main` and every pull request. To rerun only them against an existing build:

```bash
node --test tests/e2e/*.e2e.mjs
```

- The tests wire the built dashboard in headless Chrome to the built MCP server over stdio. No running server, Antigravity instance or bank connection is needed.
- Each run uses a new temporary data directory in demo mode, its own throwaway key, and has `fetch` disabled in the server. Never point tests at a real data directory.
- Requires Node.js 22.13+ and Google Chrome (`npx playwright install chrome` if missing). If an agent sandbox blocks launching Chrome, rerun the command unsandboxed.
- Every test must run in **both light and dark mode**: keep the `for (const theme of ['light', 'dark'])` loop and never hard-code one theme.
- Add journeys using `startApp(t, theme)` from `tests/e2e/harness.mjs`. Screenshots go to `$SHOTS_DIR`, or `pf-shots/e2e` under the OS temp directory.

## MCP Tool & Protocol Constraints

When adding or modifying MCP tools in `src/server/index.ts` or calling them from `src/ui/`:

1. **64-character namespaced tool ID limit**:
   - Antigravity namespaces every tool as `mcp_personal-finance_personal-finance_<toolName>` (a 38-character prefix).
   - Every `server.registerTool(...)` name in `src/server/index.ts` **must be ≤ 26 characters** so the full namespaced ID stays within the 64-character limit. Exceeding 26 characters causes MCP tool calls to be denied.
   - Before rebuilding after adding or renaming a tool, verify all registered tool names in `src/server/index.ts` are ≤ 26 characters.

2. **App-only visibility**:
   - UI-only tools called from the dashboard iframe must include `_meta: APP_ONLY_META` (`ui: { visibility: ['app'] }`) so the app can invoke them while keeping them hidden from the AI model.

3. **Payload, concurrency, and bundle limits**:
   - Keep `CallToolResult` payloads under 1 MiB, the bundled `dist/app.html` under 10 MiB, and concurrent in-flight `callServerTool` calls under 24 per view.

## No Personal Data in the Repo

Apart from the owner's email address in git commit metadata, no personally identifiable information may be committed or pushed to GitHub. This applies to code, tests, fixtures, docs, scripts, screenshots and commit messages.

- Never include real names, account or card numbers (including last four digits), real transactions or balances, tokens or Access URLs, or personal filesystem paths (use `~` or generic paths).
- Use generic placeholders instead: `Alex Doe`, `Alex & Sam`, `1234`, `bridge.example.org`.
- Test and demo data must be synthetic. Never copy data from a real database, bank sync or statement.
- Before committing, check `git diff` for anything that looks personal.
