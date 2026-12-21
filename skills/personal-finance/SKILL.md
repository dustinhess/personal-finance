---
name: personal-finance
description: Monitor checking, savings, credit card, investment holdings, and loan balances, net worth, transactions, spending breakdowns, and recurring bills through the SimpleFIN-powered Personal Finance MCP App plugin. Use when the user asks about their bank accounts, Vanguard holdings, balances, net worth, recent spending, subscriptions, cash flow, or wants to open the Personal Finance dashboard or connect SimpleFIN Bridge.
---

# Personal Finance Skill (SimpleFIN)

Use the `personal-finance` MCP server tools to inspect accounts, balances, investment holdings, net worth, transactions, cash flow, and recurring bills, and to open the interactive Personal Finance dashboard in Antigravity's sidebar or side pane.

## Available Read-Only Tools

- `open_personal_finance`: Opens the interactive dashboard (and returns a concise net worth & cash flow summary). Accepts optional `tab` (`overview` | `investments` | `transactions` | `spending` | `subscriptions` | `alerts` | `connections`), `accountId`, and `periodDays`.
- `get_accounts_overview`: Returns grouped checking, savings, credit card, investment, and loan balances, net worth, and credit utilization.
- `get_investment_holdings`: Returns brokerage and retirement holdings (symbol, shares, market value, cost basis, unrealized gain/loss) synced from SimpleFIN (e.g., Vanguard). Accepts optional `accountId` and `period` (`30d` | `60d` | `90d` | `6m` | `ytd` | `1y` | `3y` | `5y`) to include period performance, CAGR, `SPY` benchmark comparison, dividends, and per-holding period returns.
- `get_transactions`: Searches/filters transactions by `search`, `accountId`, `category`, `startDate` (`YYYY-MM-DD`), `endDate` (`YYYY-MM-DD`), `minAmount`, `maxAmount`, `pendingOnly`, and `limit`.
- `get_spending_breakdown`: Returns income, spending, net cash flow, savings rate, category totals, and top merchants for a `periodDays` window (powers the **Spending Breakdown** tab).
- `get_recurring_bills`: Detects recurring subscriptions, rent, utilities, and memberships with cadence and estimated monthly totals.
- `get_safe_to_pay`: Calculates the safe amount available from checking to apply toward credit card payments after reserving configured checking/savings low buffers and upcoming checking bills & recurring transfers through the next estimated payday (or a custom `windowDays` 1–60).
- `get_financial_alerts`: Returns active financial alerts (checking/savings low-buffer breaches, upcoming outflows dipping into checking buffer, subscription price hikes >= 5%, monthly budget overruns or high pacing, upcoming 14-day bills exceeding checking balance, and unusually large recent charges).

## Guardrails

1. **Always note the active mode**: If the tool output reports `demo` mode, state clearly that the numbers are Demo Mode sample data and direct the user to paste their SimpleFIN Setup Token in the **SimpleFIN Setup** tab of the Personal Finance app UI.
2. **Strictly read-only & never ask for tokens in chat**: Never ask the user to paste their SimpleFIN Setup Token, Access URL, or bank password into chat—direct them to enter it only in the **SimpleFIN Setup** tab (which uses `app`-only tools hidden from the model).
3. **Visual follow-up**: When the user asks to "see", "open", or "browse" their accounts, holdings, or transactions, call `open_personal_finance` with the matching `tab`.
