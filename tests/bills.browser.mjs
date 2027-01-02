// Browser UI tests for the Bills tab: annual bill formatting, Suggested Bills Confirm/Dismiss, and Reset All.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createStore, load } from './load.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

/** Local ISO date string `daysFromToday` days relative to today (negative = past, positive = future). */
function isoOffset(daysFromToday) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysFromToday, 12, 0, 0, 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

for (const theme of ['light', 'dark']) {
  test(`bills tab annual display, suggested bills actions, and reset all (${theme})`, async (t) => {
    const store = await createStore(t);
    const { buildMonthlyReport } = await load('src/server/reports.ts');
    store.setDataMode('live');
    const account = store.upsertManualAccount({
      institutionName: 'Demo Bank',
      name: 'Main Checking',
      type: 'depository',
      subtype: 'checking',
      currentBalance: 5000,
    });

    // Annual manual bill: one $120.00 charge per year, equivalent to $10.00 per month.
    store.upsertManualBill({
      name: 'Annual Water',
      category: 'Utilities',
      cadence: 'annual',
      amount: 120,
      nextDueDate: isoOffset(10),
      accountName: account.name,
    });

    // Two recent single-cycle transactions that surface in Suggested Bills.
    // Keep Annual Club Fee in the current local month even on days 1-5 so confirming it
    // surfaces Subscription Changes for this month and resetting hides the card again.
    const clubChargeDate = isoOffset(-Math.min(5, new Date().getDate() - 1));
    store.upsertTransaction({
      transactionId: 'sug_annual_1',
      accountId: account.accountId,
      itemId: account.itemId,
      name: 'Annual Club Fee',
      merchantName: 'Annual Club Fee',
      date: clubChargeDate,
      amount: -150,
      category: 'Subscriptions',
      categoryOverridden: true,
    });
    store.upsertTransaction({
      transactionId: 'sug_monthly_1',
      accountId: account.accountId,
      itemId: account.itemId,
      name: 'Local Water District',
      merchantName: 'Local Water District',
      date: isoOffset(-6),
      amount: -65,
      category: 'Utilities',
      categoryOverridden: true,
    });

    // A bill that stopped charging, so the Inactive Bills card has something to show.
    for (const daysAgo of [140, 110, 80]) {
      store.upsertTransaction({
        transactionId: `lapsed_${daysAgo}`,
        accountId: account.accountId,
        itemId: account.itemId,
        name: 'Lapsed Gym',
        merchantName: 'Lapsed Gym',
        date: isoOffset(-daysAgo),
        amount: -30,
        category: 'Subscriptions',
        categoryOverridden: true,
      });
    }

    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route('**/*', (route) => route.abort());
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.exposeFunction('callBillTool', (name, args = {}) => {
      if (name === 'app_get_dashboard') {
        return store.getDashboardPayload({ periodDays: args.periodDays ?? 30 });
      }
      if (name === 'app_get_report') {
        return { report: buildMonthlyReport(store, store.getDataMode(), args.month) };
      }
      if (name === 'app_set_recurring_rule') {
        store.setRecurringRule(args);
        return { ok: true, dashboard: store.getDashboardPayload({ periodDays: args.periodDays ?? 30 }) };
      }
      if (name === 'app_reset_bill_decisions') {
        const res = store.resetRecurringRules({ includeManual: Boolean(args.includeManual) });
        return {
          ok: true,
          ...res,
          dashboard: store.getDashboardPayload({ periodDays: args.periodDays ?? 30 }),
        };
      }
      return {};
    });

    await page.evaluate(
      ({ html, theme }) => {
        window.addEventListener('message', async (event) => {
          const { method, id, params } = event.data ?? {};
          if (id === undefined) return;
          const result = { content: [], structuredContent: {} };
          if (method === 'ui/initialize') {
            Object.assign(result, {
              protocolVersion: params.protocolVersion,
              hostInfo: { name: 'test', version: '1' },
              hostCapabilities: {},
              hostContext: { theme },
            });
          } else if (params?.name) {
            result.structuredContent = await window.callBillTool(params.name, params.arguments ?? {});
          }
          event.source.postMessage({ jsonrpc: '2.0', id, result }, '*');
        });
        const frame = document.createElement('iframe');
        frame.width = 1280;
        frame.height = 960;
        frame.srcdoc = html;
        document.body.append(frame);
      },
      { html: readFileSync('dist/app.html', 'utf8'), theme },
    );

    const f = page.frameLocator('iframe');
    await f.getByRole('button', { name: /Bills/i }).click();

    // 1. Annual bill displays both periods in Estimated Cost.
    const waterRow = f.locator('tr', { hasText: 'Annual Water' }).first();
    await waterRow.waitFor({ state: 'visible' });
    const waterCells = await waterRow.locator('td').allTextContents();
    assert.equal(waterCells[4].trim(), '—', 'annual bill Monthly Avg should be —');
    const waterCost = waterRow.getByRole('cell').nth(6);
    await waterCost.getByText('$120.00/yr', { exact: true }).waitFor({ state: 'visible' });
    await waterCost.getByText('$10.00/mo', { exact: true }).waitFor({ state: 'visible' });

    // Open DetailModal and verify annual KPI labels.
    await waterRow.click();
    const modal = f.locator('.pf-modal');
    await modal.waitFor({ state: 'visible' });
    const modalText = await modal.textContent();
    assert.match(modalText, /Annual Charge/i);
    assert.match(modalText, /\$120\.00/);
    assert.match(modalText, /Once per year/i);
    assert.match(modalText, /\$10\.00\/mo/);
    await modal.getByRole('button', { name: 'Close details' }).click();
    await modal.waitFor({ state: 'hidden' });

    const assertCollapses = async (heading, body) => {
      const card = f.locator('.pf-card').filter({ has: f.getByRole('heading', { name: heading }) });
      const headingBtn = card.getByRole('heading', { name: heading }).getByRole('button');
      assert.equal(await headingBtn.getAttribute('aria-expanded'), 'true');
      await card.locator(body).waitFor({ state: 'visible' });
      await headingBtn.click();
      await card.locator(body).waitFor({ state: 'hidden' });
      assert.equal(await headingBtn.getAttribute('aria-expanded'), 'false');
      await headingBtn.click();
      await card.locator(body).waitFor({ state: 'visible' });
      assert.equal(await headingBtn.getAttribute('aria-expanded'), 'true');
    };

    // 2. Suggested Bills shows both items; Confirm moves Annual Club Fee to Active Bills.
    const clubRow = f.locator('tr', { hasText: 'Annual Club Fee' }).first();
    await clubRow.waitFor({ state: 'visible' });
    assert.match(await clubRow.textContent(), /Annual/i);
    await clubRow.getByRole('button', { name: 'Confirm' }).click();

    const activeClubRow = f.locator('tr', { hasText: 'Annual Club Fee' }).first();
    await activeClubRow.waitFor({ state: 'visible' });
    assert.match(await activeClubRow.textContent(), /\$150\.00\/yr/);

    const changes = f.locator('.pf-card').filter({
      has: f.getByRole('heading', { name: 'Subscription Changes' }),
    });
    await changes.getByLabel('Subscription changes month').selectOption(clubChargeDate.slice(0, 7));
    const clubChange = changes.getByRole('row', { name: /Annual Club Fee/ });
    await clubChange.waitFor({ state: 'visible' });
    assert.deepEqual((await clubChange.getByRole('cell').allTextContents()).slice(-2), ['$150.00', '$12.50']);

    await assertCollapses('Subscription Changes', '#pf-sub-changes-body');

    // 3. Dismiss hides Local Water District and removes the Suggested Bills card.
    const districtRow = f.locator('tr', { hasText: 'Local Water District' }).first();
    await districtRow.waitFor({ state: 'visible' });
    await districtRow.getByRole('button', { name: 'Dismiss' }).click();
    await f.getByText('Suggested Bills').waitFor({ state: 'hidden' });
    await f.getByText('2 saved').waitFor({ state: 'visible' });

    // 4. Reset All clears both saved decisions and brings Suggested Bills back.
    await f.getByRole('button', { name: 'Reset All' }).click();
    await f.getByRole('button', { name: 'Confirm Reset (2)' }).click();
    // With nothing saved, the history card leaves the page.
    await f.getByRole('heading', { name: /Decision History/ }).waitFor({ state: 'hidden' });
    await f.getByText('2 to review').waitFor({ state: 'visible' });

    // 5. Large Bills tab cards are collapsible and expand back on toggle.
    const collapsibleCards = [
      { heading: /Upcoming Bills/, body: '#pf-upcoming-bills-body' },
      { heading: 'Recurring Bills', body: '#pf-recurring-bills-body' },
      { heading: 'Suggested Bills', body: '#pf-suggested-bills-body' },
      { heading: 'Inactive Bills', body: '#pf-inactive-bills-body' },
    ];
    for (const { heading, body } of collapsibleCards) await assertCollapses(heading, body);
    // Nothing is new this month once the decisions are reset, so that card leaves the page.
    await f.getByRole('heading', { name: 'Subscription Changes' }).waitFor({ state: 'hidden' });

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
  });
}
