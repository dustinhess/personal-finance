// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync, mkdirSync} from 'node:fs';
import {createStore} from './load.mjs';
const {chromium} = createRequire(import.meta.url)('playwright');
import {tmpdir} from 'node:os';
const SHOTS = process.env.SHOTS_DIR || `${tmpdir()}/pf-shots`;
mkdirSync(SHOTS,{recursive:true});

for (const theme of ['light','dark']) test(`PDF choose -> preview -> import (${theme})`, async t => {
  const store = await createStore(t);
  const acc = store.upsertManualAccount({name:'Bank',type:'depository',subtype:'checking',institutionName:'Test',currentBalance:100});
  const dashboard = store.getDashboardPayload({periodDays:30});
  dashboard.simplefin.connected=true;
  dashboard.simplefin.lastSyncedAt=new Date().toISOString();
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:1100}});
  page.setDefaultTimeout(4000);
  await page.route('**/*',route=>route.abort());
  await page.evaluate(({html,dashboard,theme})=>{
    window.calls=[];
    window.addEventListener('message',event=>{
      const {method,id,params}=event.data;
      if(id===undefined)return;
      const result={content:[],structuredContent:{}};
      const name=params?.name;
      if(name)window.calls.push(params);
      if(method==='ui/initialize'){
        Object.assign(result,{protocolVersion:params.protocolVersion,hostInfo:{name:'test',version:'1'},hostCapabilities:{},hostContext:{theme}});
      } else if(name==='app_get_dashboard')result.structuredContent=dashboard;
      else if(name==='app_preview_statement'&&window.summary)result.structuredContent={ok:true,format:'pdf',total:0,newCount:0,alreadyPresentCount:0,skippedRows:0,
        detectedBalance:900,firstDate:null,lastDate:null,statementDate:'2026-12-15',rows:[],funds:[
          {name:'Sample Growth Fund A',beginningBalance:600,endingBalance:550},{name:'Example Bond Index',beginningBalance:400,endingBalance:350}]};
      else if(name==='app_preview_statement')result.structuredContent={ok:true,format:'pdf',total:3,newCount:2,alreadyPresentCount:1,skippedRows:0,
        detectedBalance:2954.75,firstDate:'2026-01-05',lastDate:'2026-01-07',rows:[
          {date:'2026-01-05',name:'PAYROLL ACME INC',amount:2000,category:'Income',duplicate:false},
          {date:'2026-01-06',name:'STARBUCKS STORE 12',amount:-5.25,category:'Dining',duplicate:true},
          {date:'2026-01-07',name:'TRADER JOES',amount:-40,category:'Groceries',duplicate:false}]};
      else if(name==='app_import_statement')result.structuredContent={ok:true,format:'pdf',importedCount:2,skippedRows:0,dashboard};
      event.source.postMessage({jsonrpc:'2.0',id,result},'*');
    });
    const iframe=document.createElement('iframe');
    iframe.width=1200;iframe.height=1100;iframe.srcdoc=html;document.body.append(iframe);
  },{html:readFileSync('dist/app.html','utf8'),dashboard,theme});
  const f=page.frameLocator('iframe');
  await f.getByRole('button',{name:'Manage Accounts',exact:true}).first().click();
  const sec=f.locator('.pf-card').filter({has:f.locator('h3').filter({hasText:'Optional Fallback'})}).first();
  await sec.getByRole('button',{name:'Show',exact:true}).click();
  const subtype=sec.getByLabel('Manual account subtype');
  const labels=await subtype.locator('option').allInnerTexts();
  assert.ok(['Checking','401(k)','Roth IRA','529 Plan','Mortgage','HELOC'].every(l=>labels.includes(l)));
  await sec.locator('.pf-field').filter({hasText:'Type'}).first().locator('select').selectOption('investment');
  assert.equal(await subtype.inputValue(),'brokerage');
  await subtype.selectOption('401(k)');
  await sec.getByPlaceholder('e.g., Bank of America',{exact:true}).fill('Plan Co');
  await sec.getByPlaceholder('e.g., Primary Checking').fill('My 401k');
  await sec.getByPlaceholder('2500.00').fill('100');
  await sec.getByRole('button',{name:'Add Account',exact:true}).click();
  await page.waitForFunction(()=>window.calls.some(c=>c.name==='app_upsert_manual_account'&&c.arguments.type==='investment'&&c.arguments.subtype==='401(k)'));
  await sec.screenshot({path:`${SHOTS}/manual-${theme}.png`});
  await sec.locator('select').last().selectOption(acc.accountId);
  const pdf = Buffer.from('%PDF-1.4\nfake','latin1');
  await sec.locator('input[type=file]').setInputFiles({name:'jan.pdf',mimeType:'application/pdf',buffer:pdf});
  await f.getByTestId('pdf-loaded').waitFor();
  await sec.getByRole('button',{name:'Preview Statement',exact:true}).click();
  const prev=f.getByTestId('statement-preview');
  await prev.waitFor();
  assert.match(await prev.innerText(),/2 new of 3 PDF/);
  const call=await page.evaluate(()=>window.calls.find(c=>c.name==='app_preview_statement'));
  assert.match(call.arguments.statementText,/^pdf-base64:/);
  assert.equal(await page.evaluate(()=>window.calls.some(c=>c.name==='app_import_statement')),false);
  mkdirSync(SHOTS,{recursive:true});
  await prev.screenshot({path:`${SHOTS}/preview-${theme}.png`});
  await prev.getByRole('button',{name:/^Import 2/}).click();
  await page.waitForFunction(()=>window.calls.some(c=>c.name==='app_import_statement'));
  // Summary-only statement: funds listed, balance update gated on the checkbox.
  await page.evaluate(()=>{window.summary=true});
  await sec.locator('input[type=file]').setInputFiles({name:'plan.pdf',mimeType:'application/pdf',buffer:pdf});
  await sec.getByRole('button',{name:'Preview Statement',exact:true}).click();
  const funds=f.getByTestId('statement-funds');
  await funds.waitFor();
  assert.match(await funds.innerText(),/Sample Growth Fund A/);
  const upd=prev.getByRole('button',{name:'Update Balance from Statement'});
  assert.ok(await upd.isEnabled());
  await sec.getByLabel('Update balance if present').uncheck();
  assert.ok(await upd.isDisabled());
  await sec.getByLabel('Update balance if present').check();
  assert.ok(await upd.isEnabled());
  await prev.screenshot({path:`${SHOTS}/summary-${theme}.png`});
});
