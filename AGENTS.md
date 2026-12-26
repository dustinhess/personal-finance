# Personal Finance Plugin Rules

`~/.gemini/config/plugins/personal-finance` links to this checkout, so the live plugin runs from here.

## After changing code, UI or configuration

1. **Test:** run `npm test`. It type checks, rebuilds `dist/` and runs every test. Don't commit or push if anything fails.
2. **Commit and push:** include the rebuilt `dist/` with any `src/` change. After a rebase or merge, rebuild and commit `dist/` again, or CI fails.
3. **Release:** once per task, run `npm run release -- --notes '<release notes in Markdown>'`. Keep the single quotes so the shell doesn't run Markdown backticks. The script tests, commits, tags, pushes and publishes, so never release its own commit. Skip this step if the user asks.
4. **Restart:** finish with `npm run restart-mcp` so the live server uses the new build. If it finds no supervisor, ask the user to restart the server from **MCP Servers** settings.

Docs-only changes need only a commit and push.

If a sandbox blocks a command, retry only that command with `BypassSandbox: true`.

## End-to-end UI tests

`npm test` and CI both run these. To rerun only them against an existing build:

```bash
node --test tests/e2e/*.e2e.mjs
```

- They drive the built dashboard in headless Chrome against the built MCP server. No running server, Antigravity or bank connection is needed.
- Each run uses a temporary data directory in demo mode, with `fetch` disabled in the server. Never point tests at a real data directory.
- They need Node.js 22.13+ and Google Chrome (`npx playwright install chrome` if missing).
- Every test must run in **both light and dark mode**: keep the `for (const theme of ['light', 'dark'])` loop.
- Add journeys with `startApp(t, theme)` from `tests/e2e/harness.mjs`. Screenshots go to `$SHOTS_DIR`, or `pf-shots/e2e` under the OS temp directory.

## MCP tool limits

- **Names:** keep every `server.registerTool(...)` name to 26 characters or fewer. Antigravity adds a 38-character prefix and denies calls to names over 64. `tests/mcp.test.mjs` checks this.
- **App-only tools:** tools called only from the dashboard must include `_meta: APP_ONLY_META`, which hides them from the AI model.
- **Sizes:** keep each `CallToolResult` under 1 MiB, `dist/app.html` under 10 MiB, and concurrent `callServerTool` calls under 24 per view.

## No personal data in the repo

Never commit or push personally identifiable information. This covers code, tests, fixtures, docs, scripts, screenshots, commit messages and release notes.

- Never include real names, account or card numbers (including last four digits), real transactions or balances, tokens or Access URLs, or personal filesystem paths (use `~` or generic paths).
- Use generic placeholders instead: `Alex Doe`, `Alex & Sam`, `1234`, `bridge.example.org`.
- Test and demo data must be synthetic. Never copy data from a real database, bank sync or statement.
- Before committing, check `git diff` for anything that looks personal.
