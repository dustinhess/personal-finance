// Browser UI test: pressing Enter in the bill removal note dismisses the bill once and never saves an edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createStore } from './load.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

function isoOffset(daysFromToday) {
  return new Date(Date.now() + daysFromToday * 86_400_000).toISOString().slice(0, 10);
}

for (const theme of ['light', 'dark']) {
  test(`bill removal note Enter dismisses once without saving an edit (${theme})`, async (t) => {
    const store = await createStore(t);
    store.setDataMode('live');
    const account = store.upsertManualAccount({
      institutionName: 'Demo Bank',
      name: 'Main Checking',
      type: 'depository',
      subtype: 'checking',
      currentBalance: 5000,
    });
    for (let i = 0; i < 5; i++) {
      store.upsertTransaction({
        transactionId: `gym_${i}`,
        accountId: account.accountId,
        itemId: account.itemId,
        name: 'Riverside Gym',
        merchantName: 'Riverside Gym',
        date: isoOffset(-5 - i * 30),
        amount: -42,
        category: 'Health & Fitness',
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
    const ruleCalls = [];

    await page.exposeFunction('callBillTool', (name, args = {}) => {
      if (name === 'app_get_dashboard') {
        return store.getDashboardPayload({ periodDays: args.periodDays ?? 30 });
      }
      if (name === 'app_set_recurring_rule') {
        ruleCalls.push(args.action);
        store.setRecurringRule(args);
        return { ok: true, dashboard: store.getDashboardPayload({ periodDays: args.periodDays ?? 30 }) };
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
    const row = f.locator('tr', { hasText: 'Riverside Gym' }).first();
    await row.waitFor({ state: 'visible' });
    await row.getByRole('button', { name: 'Remove' }).click();
    const note = f.getByPlaceholder(/One-off purchase/);
    await note.fill('cancelled');
    await note.press('Enter');
    await f.locator('tr[title^="Click to inspect bill"]', { hasText: 'Riverside Gym' }).waitFor({ state: 'hidden' });
    await page.waitForTimeout(300);

    assert.deepEqual(ruleCalls, ['dismissed'], 'Enter must only dismiss, never also save an edit');
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
  });
}
