// Run against an isolated demo server and a headless Chromium debugging endpoint.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createAdminSessionToken } from "../src/lib/admin-session-token.ts";
import { createDemoAuctionState, DEMO_STATE_KEY } from "../src/lib/demo-auction.ts";

const origin = process.env.QA_ORIGIN || "http://127.0.0.1:3129";
const debugOrigin = process.env.QA_DEBUG_ORIGIN || "http://127.0.0.1:9369";
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin));
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(debugOrigin));
assert(process.env.QA_ADMIN_SECRET?.length >= 16);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

class CDP {
  pending = new Map();
  next = 0;
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    });
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    return new CDP(socket);
  }
  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 55_000);
      this.pending.set(id, { resolve, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
}

const browser = await CDP.connect((await (await fetch(`${debugOrigin}/json/version`)).json()).webSocketDebuggerUrl);
const { browserContextId } = await browser.call("Target.createBrowserContext");
const pages = [];
const results = [];
const state = createDemoAuctionState();
state.auctions = state.auctions.map(auction => ({ ...auction, status: "upcoming", starts_at: null, ends_at: null, presentation_selected: auction.id === "demo-auction" }));
state.auctions[0].description = "Dinner für zwei\n\nHosts: Anna Müller; Max Schmidt";
state.auctions[0].image_url = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="960" height="540" fill="#d6e5d3"/></svg>');
state.bids = [];
state.participants = [];

async function page(path) {
  const { targetId } = await browser.call("Target.createTarget", { url: "about:blank", browserContextId });
  const target = (await (await fetch(`${debugOrigin}/json/list`)).json()).find(item => item.id === targetId);
  const client = await CDP.connect(target.webSocketDebuggerUrl);
  pages.push(client);
  await client.call("Runtime.enable");
  await client.call("Page.enable");
  await client.call("Network.setCookie", { name: "auction_admin", value: createAdminSessionToken(process.env.QA_ADMIN_SECRET), url: origin, httpOnly: true, sameSite: "Strict" });
  await client.call("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await client.call("Page.addScriptToEvaluateOnNewDocument", { source: `if (!localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})) localStorage.setItem(${JSON.stringify(DEMO_STATE_KEY)}, ${JSON.stringify(JSON.stringify(state))});` });
  await client.call("Page.navigate", { url: origin + path });
  return client;
}
async function waitFor(client, expression, label) {
  const started = Date.now();
  while (Date.now() - started < 55_000) {
    if (await client.evaluate(expression)) return;
    await pause(100);
  }
  throw new Error(`${label}: ${await client.evaluate("document.body?.innerText.slice(0, 1500)")}`);
}
async function setHosts(client, value) {
  assert(await client.evaluate(`(() => { const field = document.getElementById('hosts');
    if (!field || field.readOnly) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`));
  await pause(100);
  await client.evaluate("document.getElementById('hosts').form.requestSubmit()");
}
async function click(client, label, inDialog = false) {
  assert(await client.evaluate(`(() => {
    const root = ${inDialog ? "document.querySelector('[role=alertdialog]')" : "document"};
    const button = [...root.querySelectorAll('button')].find(button => button.textContent === ${JSON.stringify(label)});
    if (!button || button.disabled) return false; button.click(); return true; })()`));
}
const pass = scenario => { results.push({ scenario, passed: true }); console.log(scenario); };

try {
  const admin = await page("/admin");
  const presentation = await page("/presentation");
  await waitFor(admin, "document.getElementById('hosts')?.value === 'Anna Müller; Max Schmidt'", "Legacy hosts editable");
  await waitFor(presentation, "document.getElementById('presentation-hosts')?.textContent === 'Hosts: Anna Müller; Max Schmidt'", "Legacy hosts displayed");
  assert.equal(await admin.evaluate("document.getElementById('description').value"), "Dinner für zwei");
  pass("Previously imported hosts appear as a separate editable field and presentation line");

  await setHosts(admin, "Lea Schneider; Jonas Weber");
  await waitFor(admin, `JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions[0].hosts === 'Lea Schneider; Jonas Weber'`, "Hosts saved");
  await waitFor(presentation, "document.getElementById('presentation-hosts')?.textContent === 'Hosts: Lea Schneider; Jonas Weber'", "Presentation follows host edits");
  await admin.call("Page.reload");
  await waitFor(admin, "document.getElementById('hosts')?.value === 'Lea Schneider; Jonas Weber'", "Hosts survive reload");
  pass("Manual edits persist through reload and update the open presentation tab");

  await click(admin, "Start this event");
  await waitFor(admin, "Boolean(document.querySelector('[role=alertdialog]'))", "Start confirmation");
  await click(admin, "Start event", true);
  await waitFor(presentation, "Boolean(document.querySelector('[role=timer]'))", "Live presentation timer");
  assert.equal(await admin.evaluate("document.getElementById('hosts').readOnly"), true);
  pass("Hosts stay visible during live bidding and editing is locked");

  for (const [width, height] of [[1280, 720], [1920, 1080], [3840, 2160], [390, 844]]) {
    await presentation.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await pause(300);
    const fit = await presentation.evaluate(`(() => { const hosts = document.getElementById('presentation-hosts');
      const rect = hosts.getBoundingClientRect(); const timer = document.querySelector('[role=timer]').getBoundingClientRect();
      return { visible: rect.top >= 0 && rect.bottom <= innerHeight, horizontal: document.documentElement.scrollWidth <= innerWidth,
        fontSize: parseFloat(getComputedStyle(hosts).fontSize), timerVisible: timer.bottom <= innerHeight }; })()`);
    assert(fit.visible && fit.horizontal && fit.timerVisible && fit.fontSize >= 20, JSON.stringify({ width, height, ...fit }));
    if (width === 1920) {
      const screenshot = await presentation.call("Page.captureScreenshot", { format: "png" });
      await writeFile(new URL("../qa/auction-hosts-presentation.png", import.meta.url), Buffer.from(screenshot.data, "base64"));
    }
    pass(`Hosts and timer remain visible at ${width}×${height}`);
  }

  await click(admin, "End bidding");
  await waitFor(admin, "Boolean(document.querySelector('[role=alertdialog]'))", "End confirmation");
  await click(admin, "End bidding", true);
  await waitFor(admin, "document.getElementById('hosts')?.readOnly === false", "Hosts editable after bidding");
  await setHosts(admin, "");
  await waitFor(presentation, "!document.getElementById('presentation-hosts')", "Empty hosts hidden");
  pass("Clearing hosts removes the presentation line");
  await setHosts(admin, "Anna Müller");
  await waitFor(presentation, "document.getElementById('presentation-hosts')?.textContent === 'Hosts: Anna Müller'", "Hosts restored");
  assert(await admin.evaluate("(() => { const button = [...document.querySelectorAll('button')].find(button => button.textContent === 'Duplicate'); if (!button) return false; button.click(); return true; })()"));
  await waitFor(admin, "document.getElementById('title')?.value.endsWith('(copy)')", "Event duplicated");
  assert.equal(await admin.evaluate("document.getElementById('hosts').value"), "Anna Müller");
  pass("Duplicating an event retains its hosts");
  await writeFile(new URL("../qa/auction-hosts-results.json", import.meta.url), JSON.stringify({ results }, null, 2) + "\n");
} finally {
  await browser.call("Target.disposeBrowserContext", { browserContextId });
  pages.forEach(page => page.socket.close());
  browser.socket.close();
}
