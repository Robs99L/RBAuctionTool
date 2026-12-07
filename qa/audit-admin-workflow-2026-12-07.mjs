// Browser workflow audit in an isolated local demo. No hosted writes.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createAdminSessionToken } from '../src/lib/admin-session-token.ts';
import { createDemoAuctionState, DEMO_STATE_KEY } from '../src/lib/demo-auction.ts';

const origin = process.env.QA_ORIGIN;
const debugOrigin = process.env.QA_DEBUG_ORIGIN;
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin));
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(debugOrigin));
assert(process.env.QA_ADMIN_SECRET?.length >= 16);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
class CDP {
  pending = new Map(); next = 0;
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data), pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id); clearTimeout(pending.timeout);
      if (msg.error) pending.reject(new Error(JSON.stringify(msg.error))); else pending.resolve(msg.result);
    });
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    return new CDP(socket);
  }
  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(method+' timeout')); }, 30000);
      this.pending.set(id, { resolve, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}
const browser = await CDP.connect((await (await fetch(debugOrigin+'/json/version')).json()).webSocketDebuggerUrl);
const { browserContextId } = await browser.call('Target.createBrowserContext');
const pages = [], results = [];
const state = createDemoAuctionState();
state.auctions = Array.from({length:30}, (_, i) => ({ ...state.auctions[0],
  id: 'audit-event-'+i, title: 'Charity event '+String(i+1).padStart(2,'0'),
  status: i<5?'ended':'upcoming', sort_order:i+1, starts_at:null, ends_at:null,
  presentation_selected:i===0,
}));
state.bids = []; state.participants = [];
async function page(path) {
  const { targetId } = await browser.call('Target.createTarget', { url:'about:blank', browserContextId });
  const target = (await (await fetch(debugOrigin+'/json/list')).json()).find(t => t.id===targetId);
  const p = await CDP.connect(target.webSocketDebuggerUrl); pages.push(p);
  await p.call('Runtime.enable'); await p.call('Page.enable');
  await p.call('Network.setCookie', { name:'auction_admin', value:createAdminSessionToken(process.env.QA_ADMIN_SECRET), url:origin, httpOnly:true, sameSite:'Strict' });
  await p.call('Page.addScriptToEvaluateOnNewDocument', { source:`if(!localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)}))localStorage.setItem(${JSON.stringify(DEMO_STATE_KEY)},${JSON.stringify(JSON.stringify(state))});` });
  await p.call('Emulation.setDeviceMetricsOverride', {width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await p.call('Page.navigate', {url:origin+path}); return p;
}
async function wait(p, expr, label) {
  const deadline=Date.now()+30000;
  while(Date.now()<deadline) { if(await p.eval(expr))return; await pause(100); }
  throw new Error(label+': '+await p.eval('document.body.innerText.slice(0,1500)'));
}
async function click(p, label) {
  assert(await p.eval(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(label)}||b.firstChild?.textContent.trim()===${JSON.stringify(label)});if(!b||b.disabled)return false;b.click();return true;})()`),label);
}
async function input(p, selector, value) {
  await p.eval(`(()=>{const x=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(x,${JSON.stringify(value)});x.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await pause(100);
}
const pass = scenario => { results.push({scenario,passed:true}); console.log(scenario); };
let failure;
try {
  const admin=await page('/admin'), presentation=await page('/presentation');
  await wait(admin,"document.querySelectorAll('#admin-event-list ol li').length===30",'30 events');
  assert(await admin.eval("(()=>{const x=document.getElementById('admin-event-list');return x.scrollHeight>x.clientHeight&&x.clientHeight<=400;})()"));
  pass('30 saved events use an independently scrolling queue');
  await click(admin,'Ended');
  assert.equal(await admin.eval("document.querySelectorAll('#admin-event-list ol li').length"),5);
  await click(admin,'Upcoming');
  assert.equal(await admin.eval("document.querySelectorAll('#admin-event-list ol li').length"),25);
  await input(admin,'#event-search','30');
  assert.equal(await admin.eval("document.querySelectorAll('#admin-event-list ol li').length"),1);
  assert(await admin.eval("document.querySelector('#admin-event-list').innerText.includes('Charity event 30')"));
  pass('Status filters and search find the last of 30 events');
  await click(admin,'Show selected event in list');
  assert.equal(await admin.eval("document.querySelectorAll('#admin-event-list ol li').length"),30);
  await admin.eval("document.querySelector('#admin-event-list ol li:last-child button').click()");
  await wait(admin,"document.querySelector('input[name=title]').value==='Charity event 30'",'Selection opens event 30');
  assert(await admin.eval("(()=>{const l=document.getElementById('admin-event-list').getBoundingClientRect(),s=document.querySelector('#admin-event-list [aria-current]').getBoundingClientRect();return s.top>=l.top-5&&s.bottom<=l.bottom+5;})()"));
  pass('Selecting event 30 opens its editor and reveals its queue position');
  for(const [width,height] of [[1440,900],[1024,768],[390,844]]) {
    await admin.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<600});await pause(300);
    assert(await admin.eval('document.documentElement.scrollWidth<=innerWidth'));
    pass(`Admin with 30 events fits ${width}x${height} without horizontal overflow`);
    const shot=await admin.call('Page.captureScreenshot',{format:'png'});
    await writeFile(`qa/audit-admin-${width}x${height}.png`,Buffer.from(shot.data,'base64'));
  }
  await click(admin,'Reset database');
  for(const value of ['','reset','RESET ','RESET']) {
    await input(admin,'#reset-auction-confirmation',value);
    assert.equal(await admin.eval("document.querySelector('dialog button[type=submit]').disabled"),value!=='RESET');
  }
  await click(admin,'Cancel');
  assert.equal(await admin.eval(`JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.length`),30);
  pass('Only exact RESET enables deletion; cancelling preserves all 30 events');
  await click(admin,'Reset database');
  assert.equal(await admin.eval("document.querySelector('#reset-auction-confirmation').value"),'');
  await input(admin,'#reset-auction-confirmation','RESET');
  await click(admin,'Delete all auction data');
  await wait(admin,"document.body.innerText.includes('No events yet')",'Queue empties');
  await wait(presentation,"Boolean(document.getElementById('presentation-welcome-title'))",'Presentation returns to QR');
  assert.equal(await admin.eval(`JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.length`),0);
  pass('Confirmed demo reset empties the queue and returns the other display to the QR welcome');
} catch(e) { failure=e.message;process.exitCode=1; }
finally {
  await writeFile('qa/audit-admin-workflow-2026-12-07.json',JSON.stringify({checkedAt:new Date().toISOString(),mode:'Isolated local demo browser; no hosted writes',results,failure},null,2)+'\n');
  await browser.call('Target.disposeBrowserContext',{browserContextId});pages.forEach(p=>p.socket.close());browser.socket.close();
}
console.log(JSON.stringify({passed:results.length,failure}));
