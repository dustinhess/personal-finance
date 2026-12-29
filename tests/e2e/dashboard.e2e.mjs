import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './harness.mjs';

const TABS = ['Accounts & Balances', 'Investments', 'Transactions', 'Spending Breakdown',
  'Income', 'Bills', 'Alerts', 'Reports'];

/** Perceived brightness (0-255) of the rendered page background and body text. */
const brightness = (app) => app.locator('body').evaluate((body) => {
  const luma = (css) => {
    const [r, g, b] = css.match(/[\d.]+/g).map(Number);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  };
  const style = getComputedStyle(body);
  return { background: luma(style.backgroundColor), text: luma(style.color) };
});

for (const theme of ['light', 'dark']) {
  test(`dashboard end to end (${theme})`, async (t) => {
    const ui = await startApp(t, theme);
    const { app } = ui;

    await t.test('starts on demo data in the requested theme', async () => {
      await app.getByText('Demo Mode', { exact: true }).waitFor();
      assert.equal(await app.locator('html').getAttribute('data-theme'), theme);
      const { background, text } = await brightness(app);
      assert.ok(theme === 'dark' ? background < text : background > text,
        `background ${background} vs text ${text}`);
    });

    await t.test('every tab renders', async () => {
      for (const name of TABS) {
        await ui.tab(name);
        await app.locator('.pf-tab[aria-current="page"]').filter({ hasText: name }).waitFor();
        await app.locator('.pf-card').first().waitFor();
        await ui.shot(name.split(' ')[0].toLowerCase());
      }
    });

    await t.test('year-end summary shows an example without seeding tags', async () => {
      await ui.tab('Reports');
      await app.getByRole('button', { name: 'Year-end summary' }).click();
      const totals = app.locator('.pf-card').filter({ hasText: 'Tagged totals' });
      await totals.getByText(/No tagged transactions for/).waitFor();
      assert.match(await totals.innerText(), /#vacation/);
      assert.equal(await totals.locator('tbody tr').count(), 0);
    });

    await t.test('transaction search filters the server ledger', async () => {
      await ui.tab('Transactions');
      const search = app.getByPlaceholder('Search merchant, bank, description, or category...');
      await search.fill('Northstar');
      const expected = await ui.server('app_query_transactions', { search: 'Northstar' });
      assert.ok(expected.totalCount > 0);
      const rows = app.locator('table tbody tr');
      await rows.filter({ hasNotText: 'Northstar' }).first().waitFor({ state: 'detached' });
      await rows.filter({ hasText: 'Northstar' }).first().waitFor();
      assert.equal(await rows.count(), Math.min(100, expected.totalCount));
      await search.fill('');
    });

    await t.test('a new budget is saved and survives a reload', async () => {
      await ui.tab('Spending Breakdown');
      const budgets = ui.card('Budgets');
      await budgets.getByRole('button', { name: 'Add Budget' }).click();
      await budgets.getByPlaceholder('Monthly limit ($)').fill('4321');
      await budgets.getByRole('button', { name: 'Save Budget' }).click();
      await app.getByText('Saved $4321/mo budget for Groceries.').waitFor();
      await ui.open();
      await ui.tab('Spending Breakdown');
      await ui.card('Budgets').getByText('$4,321').first().waitFor();
    });

    await t.test('adding a manual account switches to live data', async () => {
      await app.getByRole('button', { name: 'Connect SimpleFIN', exact: true }).first().click();
      const form = ui.card('Optional Fallback');
      await form.getByRole('button', { name: 'Show', exact: true }).click();
      await form.getByPlaceholder('e.g., Bank of America', { exact: true }).fill('Scratch Bank');
      await form.getByPlaceholder('e.g., Primary Checking').fill('E2E Checking');
      await form.getByPlaceholder('2500.00').fill('1234.56');
      await form.getByRole('button', { name: 'Add Account', exact: true }).click();
      await app.getByText('SimpleFIN Live', { exact: true }).waitFor();
      const dashboard = await ui.server('app_get_dashboard');
      assert.deepEqual(dashboard.accounts.map((a) => [a.name, a.currentBalance]),
        [['E2E Checking', 1234.56]]);
      // A saved form closes without an unsaved-changes prompt, onto up-to-date balances.
      await app.getByRole('button', { name: 'Done' }).click();
      await app.getByRole('dialog').waitFor({ state: 'detached' });
      await ui.tab('Accounts & Balances');
      await app.getByText('E2E Checking').first().waitFor();
    });

    await t.test('a credit card manual account saves its credit limit', async () => {
      await ui.tab('Accounts & Balances');
      await app.getByRole('button', { name: 'Connect SimpleFIN', exact: true }).first().click();
      const form = ui.card('Optional Fallback');
      await form.getByRole('button', { name: 'Show', exact: true }).click();
      assert.equal(await form.getByLabel('Manual account credit limit').count(), 0);
      await form.getByPlaceholder('e.g., Bank of America', { exact: true }).fill('Scratch Bank');
      await form.getByPlaceholder('e.g., Primary Checking').fill('E2E Card');
      await form.getByRole('combobox').nth(0).selectOption('credit');
      await form.getByPlaceholder('2500.00').fill('200');
      await form.getByLabel('Manual account credit limit').fill('5000');
      await ui.shot('credit-limit-form');
      await form.getByRole('button', { name: 'Add Account', exact: true }).click();
      await app.getByText('E2E Card').first().waitFor();
      await app.getByRole('button', { name: 'Done' }).click();
      await app.getByRole('dialog').waitFor({ state: 'detached' });
      const dashboard = await ui.server('app_get_dashboard');
      assert.equal(dashboard.accounts.find((a) => a.name === 'E2E Card').creditLimit, 5000);
    });

    ui.assertNoErrors();
  });
}

for (const theme of ['light', 'dark']) {
  test(`Manage Accounts opens over the current tab and guards unsaved input (${theme})`, async (t) => {
    const { app, page, tab, assertNoErrors, shot } = await startApp(t, theme);
    await tab('Spending');
    const opener = app.getByRole('button', { name: 'Connect SimpleFIN', exact: true }).first();
    const panel = app.getByRole('dialog', { name: 'Connect SimpleFIN' });
    const done = panel.getByRole('button', { name: 'Done' });

    // Done, a click outside and Escape all close it, leaving the tab underneath.
    for (const close of [
      () => done.click(),
      () => page.mouse.click(4, 500),
      () => page.keyboard.press('Escape'),
    ]) {
      await opener.click();
      await panel.waitFor();
      await close();
      await panel.waitFor({ state: 'detached' });
    }
    assert.equal(await app.locator('.pf-tab.active').innerText(), 'Spending Breakdown');

    await opener.click();
    await panel.getByPlaceholder('Paste your SimpleFIN Setup Token here...').fill('placeholder-token');
    await done.click();
    await panel.getByText('You have unsaved changes').waitFor();
    await shot('accounts-unsaved');
    await panel.getByRole('button', { name: 'Keep editing' }).click();
    assert.equal(
      await panel.getByPlaceholder('Paste your SimpleFIN Setup Token here...').inputValue(),
      'placeholder-token',
    );
    await done.click();
    await panel.getByRole('button', { name: 'Discard' }).click();
    await panel.waitFor({ state: 'detached' });
    assertNoErrors();
  });
}
