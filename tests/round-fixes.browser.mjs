// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

const ALERTS = [
  {id:'a-danger', severity:'danger', status:'unread', title:'Checking below buffer', detail:'x', category:'buffer'},
  {id:'a-warn', severity:'warn', status:'unread', title:'Groceries pacing high', detail:'y', category:'budget'},
];
const recat = (changed, clearedManual) => ({scanned:74, changed, otherBefore:3, otherAfter:1, keptManual:2,
  clearedManual, transitions:[], samples:[]});

test('round of functional fixes in the bundled dashboard', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  // A time zone well ahead of UTC, so a UTC "today" is visibly wrong for most of the day.
  const browser = await chromium.launch({channel:'chrome', headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({timezoneId:'Pacific/Kiritimati', acceptDownloads:true});
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const calls = [];
  const state = {failBuffer:false, recatDelay:{false:0, true:0}};
  const dashboard = args => ({...store.getDashboardPayload(args), alerts:ALERTS.map(a => ({...a}))});
  await page.exposeFunction('tool', async (name, args) => {
    calls.push({name, args});
    if (name === 'app_get_dashboard') return {structuredContent:dashboard(args)};
    if (name === 'app_set_account_buffer') {
      if (state.failBuffer) return {isError:true, content:[{type:'text', text:'Disk is read-only'}]};
      store.setAccountBuffer(args.accountId, args.bufferLow);
      return {structuredContent:{dashboard:dashboard({safeToPayWindowDays:args.safeToPayWindowDays, periodDays:args.periodDays})}};
    }
    if (name === 'app_recategorize') {
      await new Promise(r => setTimeout(r, state.recatDelay[String(args.resetManual)]));
      return {structuredContent:{result:args.resetManual ? recat(3, 0) : recat(0, 0)}};
    }
    if (name === 'app_set_alert_status') return {structuredContent:{dashboard:dashboard({})}};
    if (name === 'app_get_debug_logs') {
      const stats = {total:12, byLevel:{debug:0, info:12, warn:0, error:0}, byCategory:{tool:12, http:0, sync:0, system:0}};
      const entries = args.levels ? [] : Array.from({length:12}, (_, i) => ({
        id: i + 1,
        ts: new Date().toISOString(),
        level: 'info',
        category: 'tool',
        message: `app_get_dashboard ok (${i + 1}) https://bridge.example.org/simplefin/accounts?balances-only=1&version=2`,
        durationMs: 42 + i,
        details: i === 0 ? {tool: 'app_get_dashboard', caller: 'app', url: 'https://bridge.example.org/simplefin/accounts?version=2'} : undefined,
      }));
      return {structuredContent:{enabled:false, stats, entries, matched:entries.length, logFile:'/tmp/debug-log.jsonl'}};
    }
    return {structuredContent:{}};
  });
  await page.evaluate(({html}) => {
    window.addEventListener('message', async event => {
      const {method, id, params} = event.data;
      if (id === undefined) return;
      let result = {content:[], structuredContent:{}};
      if (method === 'ui/initialize') {
        Object.assign(result, {protocolVersion:params.protocolVersion, hostInfo:{name:'test', version:'1'},
          hostCapabilities:{}, hostContext:{theme:'light'}});
      } else if (params?.name) {
        result = {content:[], ...(await window.tool(params.name, params.arguments ?? {}))};
      }
      event.source.postMessage({jsonrpc:'2.0', id, result}, '*');
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.append(frame);
  }, {html:readFileSync('dist/app.html', 'utf8')});
  const f = page.frameLocator('iframe');
  const tab = name => f.locator('.pf-tab').filter({hasText:name}).first().click();
  const idle = () => f.locator('.pf-btn', {hasText:'Sync'}).and(f.locator(':enabled')).waitFor();
  const last = name => calls.filter(c => c.name === name).at(-1)?.args;
  await tab('Accounts');
  await idle();

  await t.test('an unsaved buffer edit survives a refresh caused by another control', async () => {
    await f.locator('.pf-stp-card').getByRole('button', {name:'Configure', exact:true}).click();
    const input = f.getByLabel('Low buffer for Everyday Checking');
    await input.fill('750');
    await f.getByRole('group', {name:'Lookahead window'}).getByRole('button', {name:'7d', exact:true}).click();
    await idle();
    assert.equal(last('app_get_dashboard').safeToPayWindowDays, 7);
    assert.equal(await input.inputValue(), '750');
  });

  await t.test('a failed buffer change keeps the saved value instead of looking cleared', async () => {
    const input = f.getByLabel('Low buffer for Everyday Checking');
    const row = f.locator('.pf-stp-editor-row').filter({has:input});
    await input.fill('900');
    await input.press('Enter');
    await f.getByText(/Saved low-balance buffer/).waitFor();
    await idle();
    assert.equal(await input.inputValue(), '900');
    state.failBuffer = true;
    await row.getByRole('button', {name:'Clear'}).click();
    await f.getByText('Disk is read-only').waitFor();
    await idle();
    assert.equal(await input.inputValue(), '900');
    state.failBuffer = false;
  });

  await t.test('the spending range never sends a reversed custom range', async () => {
    await tab('Spending Breakdown');
    await f.getByLabel('Spending period').selectOption('custom');
    await idle();
    const end = await f.getByLabel('Custom end date').inputValue();
    const after = new Date(Date.parse(end + 'T12:00:00Z') + 5 * 86400000).toISOString().slice(0, 10);
    await f.getByLabel('Custom start date').fill(after);
    await f.getByText('Start date must be on or before the end date.').waitFor();
    await f.getByLabel('Spending account').selectOption({index:1});
    await idle();
    const args = last('app_get_dashboard');
    assert.notEqual(args.spendingAccountId, null);
    assert.equal(args.spendingStartDate, undefined);
    assert.equal(args.spendingEndDate, undefined);
    await f.getByLabel('Spending account').selectOption('all');
    await f.getByLabel('Spending period').selectOption('30d');
    await idle();
  });

  await t.test('the spending CSV is named after the period on screen', async () => {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      f.getByRole('button', {name:'Export CSV'}).click(),
    ]);
    const {cashFlow} = dashboard({spendingPeriod:'30d', periodDays:30});
    assert.equal(download.suggestedFilename(), `spending-breakdown-${cashFlow.startDate}-to-${cashFlow.endDate}.csv`);
  });

  await t.test('the manual bill due date defaults to the local today', async () => {
    await tab('Bills');
    await f.getByRole('button', {name:/Add Manual Bill/}).click();
    const local = await page.evaluate(() => new Date().toLocaleDateString('en-CA'));
    assert.equal(await f.locator('input[type="date"]').filter({visible:true}).last().inputValue(), local);
  });

  await t.test('marking alerts read only touches the alerts on screen', async () => {
    await tab('Alerts');
    await f.getByRole('button', {name:'Warning', exact:true}).click();
    await f.getByRole('button', {name:/Mark Shown Read/}).click();
    await idle();
    assert.deepEqual(last('app_set_alert_status').alertIds, ['a-warn']);
    await f.getByRole('button', {name:'Info', exact:true}).click();
    await f.getByRole('button', {name:/^Unread/}).click();
    await f.getByText('No matching alerts').waitFor();
    assert.equal(await f.getByText('All caught up!').count(), 0);
    await f.getByRole('button', {name:/^All \(/}).click();
    await f.getByRole('button', {name:'All Severities'}).click();
  });

  await t.test('debug logs say when filters hide stored entries', async () => {
    await f.getByRole('tab', {name:/Debug/}).click();
    await f.getByRole('button', {name:'Errors', exact:true}).click();
    await f.getByText('None of the 12 stored entries match the current filters.').waitFor();
    await f.getByRole('button', {name:'All levels'}).click();
    await f.locator('.pf-debug-log-row').first().waitFor();
  });

  await t.test('debug logs stack into cards on mobile with no nested scroll trap or horizontal overflow', async () => {
    await page.evaluate(() => {
      const frame = document.querySelector('iframe');
      frame.width = 390;
      frame.height = 844;
    });
    await f.locator('.pf-debug-log-row').first().click();
    await f.locator('.pf-debug-log-pre').waitFor();
    const layout = await f.locator('.pf-debug-logs-card .pf-table-wrap').evaluate((wrap) => {
      const cs = getComputedStyle(wrap);
      const cellBefore = getComputedStyle(wrap.querySelector('.pf-debug-log-message'), '::before');
      return {
        maxHeight: cs.maxHeight,
        overflowY: cs.overflowY,
        beforeDisplay: cellBefore.display,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        wrapOverflow: wrap.scrollWidth - wrap.clientWidth,
      };
    });
    assert.equal(layout.maxHeight, 'none');
    assert.equal(layout.overflowY, 'visible');
    assert.equal(layout.beforeDisplay, 'none');
    assert.ok(layout.docOverflow <= 1, `expected no document horizontal overflow, got ${layout.docOverflow}px`);
    assert.ok(layout.wrapOverflow <= 1, `expected no table wrapper horizontal overflow, got ${layout.wrapOverflow}px`);
    await page.evaluate(() => {
      const frame = document.querySelector('iframe');
      frame.width = 1200;
      frame.height = 900;
    });
    await f.getByRole('tab', {name:/Financial Alerts/}).click();
  });

  await t.test('a full reset applies when no hand-set categories would be cleared', async () => {
    await tab('Transactions');
    // The keep-my-work preview is slow; its late answer must not replace the full-reset preview.
    state.recatDelay = {false:600, true:0};
    await f.getByRole('button', {name:'Re-evaluate categories'}).click();
    await f.getByText('Full reset', {exact:true}).click();
    const update = f.getByRole('button', {name:'Update 3 transactions'});
    await update.waitFor();
    await page.waitForTimeout(800);
    assert.equal(await update.isEnabled(), true);
    assert.equal(await f.getByText(/Nothing to change/).count(), 0);
  });

  await t.test('no page errors', () => assert.deepEqual(errors, []));
});
