// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

// The app's own format, for dates within half a year of today.
const friendlyDate=iso=>new Date(`${iso}T00:00`).toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});
const {chromium} = createRequire(import.meta.url)('playwright');

test('accounts and investments in the bundled dashboard', async t => {
  const store = await createStore(t);
  const add = (name,type,subtype) => store.upsertManualAccount({
    name, type, subtype, institutionName:'Test', currentBalance:100, creditLimit:type==='credit'?1000:null,
  });
  const checking = add('Bank','depository','checking');
  const card = add('Card','credit','credit card');
  const broker = add('Broker','investment','brokerage');
  const dashboard = store.getDashboardPayload({periodDays:30});
  const synced = {
    ...checking,
    accountId: 'synced-checking-1',
    name: 'Synced Checking',
    provider: 'simplefin',
    currentBalance: 2500.5,
  };
  dashboard.accounts = [...dashboard.accounts, synced];
  dashboard.allAccounts = dashboard.accounts;
  dashboard.simplefin.connected=true;
  dashboard.simplefin.lastSyncedAt=new Date().toISOString();
  const holding = store.getHoldings('demo')[0];
  dashboard.holdings = [1,0,-1].map(n => ({...holding,accountId:broker.accountId,
    holdingId:String(n),symbol:n===1?'POS':n===0?'ZERO':'SHORT',shares:n,marketValue:n*100}));
  const performance = {
    ...store.getInvestmentPerformance({period:'90d'}),
    startDate:'2025-01-01',endDate:'2025-01-11',
    startValue:1000,endValue:1100,lowValue:1000,highValue:1100,change:100,changePct:10,
    points:Array.from({length:11},(_,i)=>({
      date:`2025-01-${String(i+1).padStart(2,'0')}`,value:1000+i*10,
      changeFromStart:i*10,changeFromStartPct:i,
    })),
    holdingReturns:[],
  };
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:900}});
  page.setDefaultTimeout(3000);
  await page.route('**/*',route=>route.abort());
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.evaluate(({html,dashboard,cardId,performance})=>{
    window.calls=[];
    window.waiting={};
    window.addEventListener('message',event=>{
      const {method,id,params}=event.data;
      if(id===undefined)return;
      const result={content:[],structuredContent:{}};
      const name=params?.name;
      const send=()=>event.source.postMessage({jsonrpc:'2.0',id,result},'*');
      const fail=()=>{result.isError=true;result.content.push({type:'text',text:'Fixture error'})};
      if(name)window.calls.push(params);
      if(method==='ui/initialize'){
        Object.assign(result,{protocolVersion:params.protocolVersion,hostInfo:{name:'test',version:'1'},
          hostCapabilities:{},hostContext:{theme:'light'}});
      } else if(name==='app_get_dashboard')result.structuredContent=dashboard;
      else if(name==='app_override_account_type')fail();
      else if(name==='app_update_manual_balance'){
        const {accountId,balance}=params.arguments;
        dashboard.accounts=dashboard.accounts.map(a=>a.accountId===accountId?{...a,currentBalance:balance}:a);
        dashboard.allAccounts=dashboard.accounts;
        result.structuredContent={dashboard};
      } else if(name==='app_sync_simplefin'){
        dashboard.accounts=dashboard.accounts.filter(a=>a.accountId!==cardId);
        dashboard.allAccounts=dashboard.accounts;
        dashboard.asOf=new Date().toISOString();
        result.structuredContent={dashboard,results:[]};
      } else if(name==='app_investment_history'){
        const {period}=params.arguments;
        result.structuredContent={performance:{
          ...performance,period,periodLabel:'Sample '+period,points:period==='90d'?performance.points:[],
        }};
        if(period==='30d'){window.waiting.history=send;return}
        if(period==='60d')fail();
      } else if(name==='app_investment_savings'){
        const {window:range}=params.arguments;
        result.structuredContent={investmentSavings:{...dashboard.investmentSavings,window:range,
          contributionCount:1,totalContributions:4321}};
        if(range==='ytd' && !window.released){window.waiting.savings=send;return}
        if(range==='ytd')fail();
      }
      send();
    });
    const iframe=document.createElement('iframe');
    iframe.width=1200;iframe.height=900;iframe.srcdoc=html;document.body.append(iframe);
  },{html:readFileSync('dist/app.html','utf8'),dashboard,cardId:card.accountId,performance});
  const f=page.frameLocator('iframe');
  const button=(name,root=f)=>root.getByRole('button',{name,exact:true}).first();
  const section=name=>f.locator('.pf-card').filter({has:f.locator('h3').filter({hasText:name})}).first();
  const settle=()=>f.locator('body').evaluate(el=>new Promise(resolve=>el.ownerDocument.defaultView.requestAnimationFrame(
    ()=>el.ownerDocument.defaultView.requestAnimationFrame(()=>resolve(true)))));
  await button('Manage Accounts').click();
  await t.test('Active Data Source, SimpleFIN Bridge Setup, and Active Connections start collapsed when connected and toggle',async()=>{
    for (const [heading, bodyId] of [
      ['Active Data Source', '#pf-data-source-body'],
      ['SimpleFIN Bridge Setup', '#pf-simplefin-setup-body'],
      ['Active Connections', '#pf-active-connections-body'],
    ]) {
      const card=section(heading);
      const toggle=card.locator('.pf-card-toggle');
      assert.ok(await toggle.isVisible());
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      assert.equal(await card.locator(bodyId).count(),0);
      await toggle.click();
      assert.ok(await card.locator(bodyId).isVisible());
      const collapseBtn=card.locator('.pf-card-toggle');
      assert.equal(await collapseBtn.getAttribute('aria-expanded'),'true');
      await collapseBtn.click();
      assert.equal(await card.locator(bodyId).count(),0);
    }

    const categoriesCard=section('Account Categories');
    const categoriesBody=categoriesCard.locator('#pf-account-categories-body');
    const categoriesCollapse=categoriesCard.locator('.pf-card-toggle');
    assert.ok(await categoriesBody.isVisible());
    assert.equal(await categoriesCollapse.getAttribute('aria-expanded'),'true');
    await categoriesCollapse.click();
    assert.equal(await categoriesBody.count(),0);
    await categoriesCard.locator('h3').getByRole('button').click();
    assert.ok(await categoriesBody.isVisible());

    const fallbackCard=section('Manual Accounts');
    const fallbackBody=fallbackCard.locator('#pf-manual-fallback-body');
    const fallbackHeadingBtn=fallbackCard.locator('h3').getByRole('button');
    assert.equal(await fallbackBody.count(),0);
    assert.equal(await fallbackHeadingBtn.getAttribute('aria-expanded'),'false');
    await fallbackHeadingBtn.click();
    assert.ok(await fallbackBody.isVisible());
    assert.equal(await fallbackHeadingBtn.getAttribute('aria-expanded'),'true');
    await fallbackCard.locator('.pf-card-toggle').click();
    assert.equal(await fallbackBody.count(),0);
  });
  await section('Manual Accounts').locator('.pf-card-toggle').click();
  await t.test('failed credit limit changes restore the saved amount',async()=>{
    const limit=f.getByPlaceholder('e.g. 15000');
    await limit.fill('2800');
    await limit.press('Enter');
    await f.getByText('Fixture error').first().waitFor();
    assert.equal(await limit.inputValue(),'1000');
  });
  await t.test('balance column shows read-only synced balances and editable manual balances with Save',async()=>{
    assert.ok(await f.getByRole('columnheader',{name:/^Balance/}).isVisible());
    assert.equal(await f.getByRole('columnheader',{name:/Balance Update/}).count(),0);
    assert.ok(await f.getByRole('columnheader',{name:/Source/}).isVisible());
    assert.ok(await f.getByRole('cell',{name:'Manual',exact:true}).first().isVisible());
    const syncedRow=f.locator('tbody tr').filter({hasText:'Synced Checking'}).first();
    const syncedBalCell=syncedRow.locator('td').nth(7);
    assert.ok(await syncedBalCell.getByText('$2,500.50').isVisible());
    assert.equal(await syncedBalCell.getByText('Synced').count(),0);
    assert.ok(await syncedBalCell.getByLabel('Read-only synced balance').isVisible());
    assert.equal(await syncedBalCell.locator('input').count(),0);
    assert.equal(await syncedBalCell.getByRole('button',{name:'Save'}).count(),0);

    const names=async()=>f.locator('button[title^="Click to sort"]').first().evaluate(b=>{
      const tbl=b.closest('table');return [...tbl.querySelectorAll('tbody tr td:nth-child(2) div:first-child')].map(d=>d.textContent.trim().replace(/•+\d*/,'').trim());});
    await f.locator('th button').filter({hasText:/^Account/}).click();
    const asc=await names();
    assert.deepEqual(asc,[...asc].sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase())));
    await f.locator('th button').filter({hasText:/^Account/}).click();
    const desc=await names();
    assert.deepEqual(desc,[...asc].reverse());
    await f.locator('th button').filter({hasText:/^Account/}).click();

    const bankRow=f.locator('tbody tr').filter({hasText:'Bank'}).first();
    const quick=f.getByLabel('Balance for Bank');
    assert.equal(await quick.inputValue(),'$100.00');
    assert.equal(await bankRow.getByRole('button',{name:'Save'}).count(),0);

    await quick.fill('not money');
    const saveBtn=bankRow.getByRole('button',{name:'Save'});
    assert.ok(await saveBtn.isVisible());
    await saveBtn.click();
    await settle();
    assert.equal(await page.evaluate(()=>window.calls.some(c=>c.name==='app_update_manual_balance')),false);

    await quick.press('Escape');
    assert.equal(await quick.inputValue(),'$100.00');
    assert.equal(await bankRow.getByRole('button',{name:'Save'}).count(),0);

    await quick.fill('$1,500.25');
    assert.ok(await saveBtn.isVisible());
    await saveBtn.click();
    await page.waitForFunction(id=>window.calls.some(c=>c.name==='app_update_manual_balance'
      && c.arguments.accountId===id && c.arguments.balance===1500.25),checking.accountId);
    assert.equal(await quick.inputValue(),'$1,500.25');
    assert.equal(await bankRow.getByRole('button',{name:'Save'}).count(),0);
  });
  await t.test('malformed balances never create a manual account',async()=>{
    await f.getByPlaceholder('e.g., Bank of America',{exact:true}).fill('Test Bank');
    await f.getByPlaceholder('e.g., Primary Checking').fill('My checking');
    const balance=f.getByPlaceholder('2500.00');
    await balance.fill('12,34');
    await button('Add Account').click();
    await settle();
    assert.equal(await page.evaluate(()=>window.calls.some(c=>c.name==='app_upsert_manual_account')),false);
    await balance.fill('$1,234.56');
    await button('Add Account').click();
    await page.waitForFunction(()=>window.calls.some(c=>c.name==='app_upsert_manual_account' && c.arguments.currentBalance===1234.56));
  });
  await t.test('a missing statement destination never redirects to another account',async()=>{
    const target=section('Manual Accounts').locator('select').last();
    await target.selectOption(card.accountId);
    await f.getByPlaceholder('Or paste CSV / OFX rows...').fill('Date,Description,Amount\n2025-01-01,Shop,-10');
    // The header Sync sits behind the panel; dispatch it to stand in for a refresh arriving meanwhile.
    await button('Sync').dispatchEvent('click');
    await f.getByText('Refreshed SimpleFIN dashboard.').waitFor();
    await settle();
    assert.ok(await button('Sync').isEnabled());
    assert.equal(await f.getByPlaceholder('Or paste CSV / OFX rows...').inputValue(),'Date,Description,Amount\n2025-01-01,Shop,-10');
    assert.equal(await target.inputValue(),'');
    assert.ok(await button('Preview Statement').isDisabled());
    await target.selectOption(checking.accountId);
    assert.ok(await button('Preview Statement').isEnabled());
  });
  await button('Done').click();
  await button('Discard').click();
  await f.locator('.pf-tab').filter({hasText:'Investments'}).click();
  const history=section('Investment Performance');
  const savings=section('Monthly Saving Summary');
  const returns=period=>f.getByRole('columnheader',{name:'Sample '+period+' Return',exact:true});
  await returns('90d').waitFor();
  await t.test('hide zero keeps short positions visible',async()=>{
    assert.ok(await f.getByText('SHORT',{exact:true}).isVisible());
    assert.equal(await f.getByText('ZERO',{exact:true}).isVisible(),false);
  });
  await t.test('performance hover follows plotted dates in a wide chart',async()=>{
    const chart=history.getByRole('img',{name:/Investment performance over/});
    for(const index of [0,3,10]){
      const {position,plotX}=await chart.evaluate((svg,fraction)=>{
        const bounds=svg.getBoundingClientRect();
        const viewBox=svg.viewBox.baseVal;
        const gridLine=svg.querySelector('line');
        const left=gridLine.x1.baseVal.value;
        const right=gridLine.x2.baseVal.value;
        const plotX=left+(right-left)*fraction;
        const point=new DOMPoint(plotX,viewBox.height/2).matrixTransform(svg.getScreenCTM());
        return {position:{x:point.x-bounds.left,y:point.y-bounds.top},plotX};
      },index/(performance.points.length-1));
      await chart.hover({position});
      const date=friendlyDate(performance.points[index].date);
      assert.match(await history.innerText(),new RegExp(`As of ${date}`));
      assert.equal(Number(await chart.locator('circle').getAttribute('cx')),plotX);
    }
    await history.getByRole('heading',{name:'Investment Performance'}).hover();
    assert.equal(await chart.locator('circle').count(),0);
  });
  await t.test('cached performance supersedes a slower pending period',async()=>{
    await button('30D',history).click();
    await page.waitForFunction(()=>window.waiting.history!==undefined);
    await button('90D',history).click();
    await settle();
    await page.evaluate(()=>window.waiting.history());
    await settle();
    assert.ok(await returns('90d').isVisible());
    assert.doesNotMatch(await history.innerText(),/Loading/);
  });
  await t.test('history errors clear stale period returns',async()=>{
    await button('60D',history).click();
    await settle();
    assert.ok(await history.getByRole('alert').isVisible());
    assert.equal(await f.getByText(/Sample .* Return/).count(),0);
  });
  await button('12M',savings).click();
  await savings.getByText('$4,321.00',{exact:true}).first().waitFor();
  await t.test('returning to cached savings stops the pending spinner',async()=>{
    await button('YTD',savings).click();
    await page.waitForFunction(()=>window.waiting.savings!==undefined);
    await button('12M',savings).click();
    await settle();
    await page.evaluate(()=>{window.released=true;window.waiting.savings()});
    await settle();
    assert.doesNotMatch(await savings.innerText(),/Loading/);
  });
  await t.test('savings errors do not present another window as current',async()=>{
    await button('YTD',savings).click();
    await settle();
    assert.ok(await savings.getByRole('alert').isVisible());
    assert.doesNotMatch(await savings.innerText(),/4,321/);
  });
  await t.test('large Investments cards are collapsible and expand back',async()=>{
    for (const [heading, bodyId] of [
      ['Investment Performance', '#pf-inv-performance-body'],
      ['Monthly Saving Summary', '#pf-inv-savings-body'],
      ['Asset Allocation', '#pf-inv-allocation-body'],
      ['Portfolio Positions', '#pf-inv-positions-body'],
    ]) {
      const card=section(heading);
      const body=card.locator(bodyId);
      const collapseBtn=card.locator('.pf-card-toggle');
      assert.ok(await body.isVisible());
      assert.equal(await collapseBtn.getAttribute('aria-expanded'),'true');
      await collapseBtn.click();
      assert.equal(await body.count(),0);
      const expandBtn=card.locator('.pf-card-toggle');
      assert.equal(await expandBtn.getAttribute('aria-expanded'),'false');
      await expandBtn.click();
      assert.ok(await body.isVisible());
    }
  });
  await t.test('account categories table has no desktop horizontal overflow and keeps headers sticky',async()=>{
    await page.setViewportSize({width:1280,height:800});
    await f.getByRole('button',{name:/Manage Accounts|Add Accounts/}).click();
    const wrap=f.locator('.pf-table-wrap-sticky').first();
    await wrap.waitFor();
    const check=await wrap.evaluate(el=>{
      const th=el.querySelector('thead th');
      if(!th) return null;
      const style=getComputedStyle(th);
      const thTopBefore=th.getBoundingClientRect().top;
      const horizOverflow=el.scrollWidth-el.clientWidth;
      // Verify sticky positioning even when the fixture has fewer rows than max-height.
      const prevMax=el.style.maxHeight;
      el.style.maxHeight='60px';
      el.scrollTop=120;
      const thTopAfter=th.getBoundingClientRect().top;
      // Shorter content re-centers the pop-in panel, so compare against the wrap's position now.
      const wrapTopAfter=el.getBoundingClientRect().top;
      el.style.maxHeight=prevMax;
      return {position:style.position,top:style.top,wrapTopAfter,thTopBefore,thTopAfter,horizOverflow,bg:style.backgroundColor};
    });
    assert.ok(check,'expected sticky header cell');
    assert.equal(check.position,'sticky');
    assert.equal(check.top,'0px');
    assert.notEqual(check.bg,'rgba(0, 0, 0, 0)');
    assert.ok(check.horizOverflow<=1,`expected no horizontal overflow on desktop (overflow=${check.horizOverflow}px)`);
    assert.ok(Math.abs(check.thTopAfter-check.wrapTopAfter)<=2,`expected header pinned to top after scroll (got ${check.thTopAfter} vs ${check.wrapTopAfter})`);
  });
  await t.test('account categories stacks into cards with no horizontal overflow on mobile',async()=>{
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{const iframe=document.querySelector('iframe');iframe.width='390';iframe.style.width='390px';iframe.height='844';});
    const wrap=f.locator('.pf-table-wrap-sticky').first();
    await wrap.waitFor();
    await settle();
    const mobile=await wrap.evaluate(el=>{
      const thead=el.querySelector('thead');
      const doc=el.ownerDocument.documentElement;
      return {
        theadDisplay:thead?getComputedStyle(thead).display:null,
        wrapOverflow:el.scrollWidth-el.clientWidth,
        docOverflow:doc.scrollWidth-doc.clientWidth,
      };
    });
    assert.equal(mobile.theadDisplay,'none','expected table header hidden in mobile card layout');
    assert.ok(mobile.wrapOverflow<=1,`expected no table horizontal overflow on mobile (overflow=${mobile.wrapOverflow}px)`);
    assert.ok(mobile.docOverflow<=1,`expected no page horizontal overflow on mobile (overflow=${mobile.docOverflow}px)`);
  });
  assert.deepEqual(errors,[]);
});

test('SimpleFIN Bridge Setup auto-collapses after connecting', async t => {
  const store = await createStore(t);
  const dashboard = store.getDashboardPayload({periodDays:30});
  dashboard.simplefin.connected = false;
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.evaluate(({html, dashboard}) => {
    window.addEventListener('message', event => {
      const {method, id, params} = event.data;
      if (id === undefined) return;
      const result = {content: [], structuredContent: {}};
      const name = params?.name;
      if (method === 'ui/initialize') {
        Object.assign(result, {
          protocolVersion: params.protocolVersion,
          hostInfo: {name: 'test', version: '1'},
          hostCapabilities: {},
          hostContext: {theme: 'light'},
        });
      } else if (name === 'app_get_dashboard') {
        result.structuredContent = dashboard;
      } else if (name === 'app_connect_simplefin') {
        dashboard.simplefin.connected = true;
        result.structuredContent = {
          dashboard,
          synced: {accountsSynced: 1, transactionsSynced: 0, holdingsSynced: 0},
        };
      }
      event.source.postMessage({jsonrpc: '2.0', id, result}, '*');
    });
    const iframe = document.createElement('iframe');
    iframe.width = 1200;
    iframe.height = 900;
    iframe.srcdoc = html;
    document.body.append(iframe);
  }, {html: readFileSync('dist/app.html', 'utf8'), dashboard});
  const f = page.frameLocator('iframe');
  const button = (name, root = f) => root.getByRole('button', {name, exact: true}).first();
  const section = name => f.locator('.pf-card').filter({has: f.locator('h3').filter({hasText: name})}).first();

  await button('Add Accounts').click();
  const dataSourceCard = section('Active Data Source');
  const setupCard = section('SimpleFIN Bridge Setup');
  const connectionsCard = section('Active Connections');
  const tokenInput = setupCard.getByPlaceholder('Paste your SimpleFIN Setup Token here...');

  // All three panels start expanded when not connected
  for (const [card, bodyId] of [
    [dataSourceCard, '#pf-data-source-body'],
    [setupCard, '#pf-simplefin-setup-body'],
    [connectionsCard, '#pf-active-connections-body'],
  ]) {
    assert.ok(await card.locator(bodyId).isVisible());
    assert.equal(await card.locator('.pf-card-toggle').getAttribute('aria-expanded'), 'true');
  }

  // Manual collapse and re-expand before connecting
  await setupCard.locator('.pf-card-toggle').click();
  assert.equal(await setupCard.locator('#pf-simplefin-setup-body').count(), 0);
  await setupCard.locator('.pf-card-toggle').click();
  assert.ok(await tokenInput.isVisible());

  // Submitting a setup token auto-collapses all three panels
  await tokenInput.fill('dGVzdC10b2tlbi1wbGFjZWhvbGRlcg==');
  await button('Claim Token & Sync Accounts', setupCard).click();
  await setupCard.getByText('Connected', {exact: true}).waitFor();
  for (const [card, bodyId] of [
    [dataSourceCard, '#pf-data-source-body'],
    [setupCard, '#pf-simplefin-setup-body'],
    [connectionsCard, '#pf-active-connections-body'],
  ]) {
    assert.equal(await card.locator('.pf-card-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(await card.locator(bodyId).count(), 0);
  }
  assert.deepEqual(errors, []);
});
