// After npm run build, run node --test tests/auto-sync.browser.mjs with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

for (const theme of ['light', 'dark']) {
  for (const [frequency, syncsOnOpen, viewer] of [['off', 0], ['daily', 1], ['weekly', 1], ['daily', 0, 'passkey'], ['weekly', 0, 'proxy']]) {
    test(`auto-sync ${frequency} ${viewer ?? 'owner'} makes ${syncsOnOpen} syncs when the dashboard opens (${theme})`, async t => {
      const store = await createStore(t);
      store.setAutoSyncFrequency(frequency);
      const dashboard = store.getDashboardPayload({periodDays:30});
      dashboard.mode = 'live';
      dashboard.simplefin.connected = true;
      // Older than the 30-minute cooldown, so only the schedule can prevent the sync.
      dashboard.simplefin.lastSyncedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

      const browser = await chromium.launch({channel:'chrome', headless:true});
      t.after(() => browser.close());
      const page = await browser.newPage({colorScheme:theme});
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => route.abort());
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      await page.evaluate(({html, dashboard, theme, viewer}) => {
        window.syncs = 0;
        window.addEventListener('message', event => {
          const {method, id, params} = event.data;
          if (id === undefined) return;
          const result = {content:[], structuredContent:{}};
          if (method === 'ui/initialize') {
            Object.assign(result, {protocolVersion:params.protocolVersion, hostInfo:{name:'test',version:'1'},
              hostCapabilities:{}, hostContext:{theme, pwaRole: viewer === 'passkey' ? 'readonly' : undefined}});
          } else if (params?.name === 'app_get_dashboard') {
            result.structuredContent = {...dashboard, viewOnly: viewer === 'proxy'};
          } else if (params?.name === 'app_sync_simplefin') {
            window.syncs++;
            result.structuredContent = {dashboard, results:[]};
          }
          event.source.postMessage({jsonrpc:'2.0', id, result}, '*');
        });
        const frame = document.createElement('iframe');
        frame.width = 1200;
        frame.height = 900;
        frame.srcdoc = html;
        document.body.append(frame);
      }, {html:readFileSync('dist/app.html','utf8'), dashboard, theme, viewer});

      // The sync on opening starts before the button can be used, so once a manual sync
      // has finished, any other sync has been counted too.
      const f = page.frameLocator('iframe');
      if (viewer) {
        await f.getByText('View Only', {exact:true}).waitFor();
        assert.equal(await page.evaluate(() => window.syncs), 0);
        assert.deepEqual(errors, []);
        return;
      }
      await f.getByRole('button', {name:'Sync', exact:true}).first().click();
      await f.getByText('Refreshed SimpleFIN dashboard.', {exact:true}).first().waitFor();
      assert.equal(await page.evaluate(() => window.syncs), syncsOnOpen + 1);
      assert.deepEqual(errors, []);
    });
  }
}
