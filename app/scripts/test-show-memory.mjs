// Offline built-UI smoke test. No server/port, real accounts, providers, or network.
// node scripts/test-show-memory.mjs [built app directory]
import { chromium, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
const root=resolve(process.argv[2]||'dist'), origin='https://radio.test', station='seed-station-881';
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json','.woff2':'font/woff2','.png':'image/png'};
const browser=await chromium.launch();
try {
  for (const width of [1280,390]) {
    const ctx=await browser.newContext({viewport:{width,height:840},serviceWorkers:'block'});
    const page=await ctx.newPage();
    const errors=[]; page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async r=>{
      const u=new URL(r.request().url());
      if (u.origin!==origin || u.pathname.startsWith('/api/')) return r.fulfill({status:404,body:'{}',contentType:'application/json'});
      const f=resolve(root,'.'+(u.pathname==='/'?'/index.html':u.pathname));
      if (!f.startsWith(root+sep)) return r.abort();
      try {await r.fulfill({body:await readFile(f),contentType:mime[extname(f)]||'application/octet-stream'});}catch{await r.fulfill({status:404,body:''});}
    });
    await page.goto(origin+'/#/stations/'+station);
    const open=page.getByRole('button',{name:'Show Memory',exact:true});
    await expect(open).toBeVisible({timeout:12000}); await open.click();
    await expect(page.getByText('No public host lines remembered today.')).toBeVisible();
    // Seed only a synthetic completed line in this fresh browser profile.
    await page.evaluate(async (station)=>{
      const id='show-memory:'+station;const now=Date.now(),d=new Date(now);
      const text='I listen for the brushed snare.';
      const value=[{id:'sample:0',show:'sample',at:now,day:[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-'),speaker:'seed-host-jules',name:'Jules',text,quote:text,kind:'line'}];
      await new Promise((ok,no)=>{const open=indexedDB.open('hostcaster');open.onsuccess=()=>{const db=open.result,tx=db.transaction('kv','readwrite');tx.objectStore('kv').put({id,value,fetchedAt:now,updatedAt:now,createdAt:now});tx.oncomplete=()=>{db.close();ok()};tx.onerror=()=>no(tx.error);};});
    },station);
    await page.reload();await open.click();await expect(page.getByText('I listen for the brushed snare.',{exact:true}).first()).toBeVisible();
    await page.getByRole('button',{name:'Keep',exact:true}).click();
    await page.getByRole('button',{name:'Lasting memories'}).click();
    await expect(page.getByRole('button',{name:'Unpin'})).toBeVisible();
    await page.getByRole('button',{name:'Correct',exact:true}).click();
    await page.getByLabel('Correct memory').fill('I listen for the bass.');
    await page.getByRole('button',{name:'Save correction'}).click();
    await expect(page.getByText('I listen for the bass.',{exact:true})).toBeVisible();
    await page.getByText('Why saved?',{exact:true}).click();
    await expect(page.getByText(/From a completed on-air line.*brushed snare/)).toBeVisible();
    page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'Forget',exact:true}).click();
    await expect(page.getByText(/No lasting show memories yet/)).toBeVisible();
    if (errors.length) throw new Error(errors.join('; '));
    console.log(width+'px: open, empty state, keep, correct, provenance and forget passed');
    await ctx.close();
  }
} finally {await browser.close();}
