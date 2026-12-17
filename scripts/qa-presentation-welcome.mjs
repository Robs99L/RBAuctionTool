// Isolated local demo only. No Supabase calls or production auction changes.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import sharp from "sharp";
import { createAdminSessionToken } from "../src/lib/admin-session-token.ts";
import { createDemoAuctionState, DEMO_STATE_KEY, DEMO_PARTICIPANT_KEY } from "../src/lib/demo-auction.ts";

const origin = process.env.QA_ORIGIN || "http://localhost:3113";
const debugOrigin = process.env.QA_DEBUG_ORIGIN || "http://localhost:9353";
const secret = process.env.QA_ADMIN_SECRET;
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin));
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(debugOrigin));
assert(secret?.length >= 16, "Use the isolated test server's ADMIN_SECRET");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

class CDP {
  pending = new Map();
  handlers = new Map();
  next = 0;
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        clearTimeout(call.timeout);
        if (message.error) call.reject(new Error(JSON.stringify(message.error)));
        else call.resolve(message.result);
      } else for (const fn of this.handlers.get(message.method) || []) fn(message.params);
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
  on(event, fn) { this.handlers.set(event, [...(this.handlers.get(event) || []), fn]); }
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
const failures = [];
const results = [];
const state = createDemoAuctionState();
state.auctions = state.auctions.map(auction => ({ ...auction, status: "upcoming", starts_at: null, ends_at: null, presentation_selected: false }));
state.bids = [];
state.participants = [];

async function page(path) {
  const { targetId } = await browser.call("Target.createTarget", { url: "about:blank", browserContextId });
  const target = (await (await fetch(`${debugOrigin}/json/list`)).json()).find(item => item.id === targetId);
  const client = await CDP.connect(target.webSocketDebuggerUrl);
  pages.push(client);
  await client.call("Runtime.enable");
  await client.call("Page.enable");
  await client.call("Network.setCookie", { name: "auction_admin", value: createAdminSessionToken(secret), url: origin, httpOnly: true, sameSite: "Strict" });
  await client.call("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  client.on("Runtime.exceptionThrown", event => failures.push({ path, error: event.exceptionDetails.text }));
  await client.call("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (!localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})) {
      localStorage.setItem(${JSON.stringify(DEMO_STATE_KEY)}, ${JSON.stringify(JSON.stringify(state))});
      localStorage.removeItem(${JSON.stringify(DEMO_PARTICIPANT_KEY)});
    }` });
  await client.call("Page.navigate", { url: origin + path });
  return client;
}
async function waitFor(client, expression, label, timeout = 25_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await client.evaluate(expression)) return;
    await pause(100);
  }
  throw new Error(`${label}: ${await client.evaluate("document.body?.innerText.slice(0, 1500)")}`);
}
async function click(client, label, dialog = false) {
  assert(await client.evaluate(`(() => {
    const root = ${dialog ? "document.querySelector('[role=alertdialog]')" : "document"};
    const button = [...root.querySelectorAll('button')].find(button => button.innerText.trim() === ${JSON.stringify(label)} || button.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click(); return true;
  })()`), `Enabled button: ${label}; current buttons: ${await client.evaluate("[...document.querySelectorAll('button')].map(button => ({ text: button.innerText.trim(), disabled: button.disabled }))")}`);
}
async function select(client, title) {
  assert(await client.evaluate(`(() => {
    const button = [...document.querySelectorAll('button[aria-pressed]')].find(button => button.querySelector('strong')?.textContent === ${JSON.stringify(title)});
    if (!button) return false;
    button.click(); return true;
  })()`));
}
const pass = scenario => { results.push({ scenario, passed: true }); console.log(scenario); };
try {
  const admin = await page("/admin");
  const presentation = await page("/presentation");
  const participant = await page("/");
  await waitFor(admin, "document.body.innerText.includes('Welcome & registration QR code')", "Admin welcome control");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-welcome-title'))", "Welcome slide");
  await waitFor(presentation, "(() => { const qr = document.querySelector('img[alt^=\"Scan this QR\"]'); return qr?.complete && qr.naturalWidth > 0; })()", "QR image loads");
  await waitFor(participant, "Boolean(document.querySelector('input[type=email]'))", "Participant registration before start");
  assert.equal(await presentation.evaluate("document.querySelector('[role=timer]') === null && !document.getElementById('presentation-event-title')"), true);
  assert.equal(await admin.evaluate("[...document.querySelectorAll('button')].find(button => button.innerText.trim() === 'Start this event')?.disabled"), true);
  pass("The QR welcome slide appears before auction start while participant registration is open");

  await presentation.call("Page.bringToFront");
  for (const [width, height] of [[1920, 1080], [1280, 720], [3840, 2160], [390, 844]]) {
    await presentation.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await presentation.evaluate("document.querySelector('img[alt^=\"Scan this QR\"]').decode()");
    await presentation.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await pause(300);
    const fit = await presentation.evaluate(`(() => {
      const title = document.getElementById('presentation-welcome-title').getBoundingClientRect();
      const qr = document.querySelector('img[alt^="Scan this QR"]').getBoundingClientRect();
      return { width: window.innerWidth, height: window.innerHeight, qrWidth: qr.width,
        horizontal: document.documentElement.scrollWidth <= window.innerWidth,
        visible: title.top >= 0 && qr.top >= 0 && qr.bottom <= window.innerHeight,
        square: Math.abs(qr.width - qr.height) < 1 };
    })()`);
    assert(fit.horizontal && fit.visible && fit.square, JSON.stringify(fit));
    const screenshot = await presentation.call("Page.captureScreenshot", { format: "png" });
    const screenshotBytes = Buffer.from(screenshot.data, "base64");
    const qrRect = await presentation.evaluate(`(() => { const r = document.querySelector('img[alt^="Scan this QR"]').getBoundingClientRect();
      return { left: Math.ceil(r.left), top: Math.ceil(r.top), width: Math.floor(r.width), height: Math.floor(r.height) }; })()`);
    const stats = await sharp(screenshotBytes).extract(qrRect).stats();
    assert(stats.channels.slice(0, 3).every(channel => channel.min < 10), "The captured QR contains its black modules");
    await writeFile(new URL(`../qa/presentation-welcome-${width}x${height}.png`, import.meta.url), screenshotBytes);
    pass(`The welcome title and square QR fit ${width}x${height} without clipping`);
  }
  await presentation.call("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  const qrValue = await presentation.evaluate(`(async () => {
    if (!('BarcodeDetector' in window)) return null;
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    const [code] = await detector.detect(document.querySelector('img[alt^="Scan this QR"]'));
    return code?.rawValue ?? null;
  })()`);
  if (qrValue) {
    const url = new URL(qrValue);
    assert.equal(url.protocol, "https:");
    results.push({ scenario: "QR decodes to the auction registration link", passed: true, url: qrValue });
  }
  await presentation.call("Page.reload");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-welcome-title'))", "Welcome survives reload");
  pass("Reloading before start retains the QR welcome slide");
  await select(admin, "Signed Abstract Lithograph");
  await click(admin, "Start auction");
  await waitFor(presentation, "document.getElementById('presentation-event-title')?.textContent === 'Original Eames Lounge Chair'", "First queued event appears");
  await waitFor(admin, "document.querySelector('input[name=title]')?.value === 'Original Eames Lounge Chair'", "Admin selects first event");
  assert.equal(await presentation.evaluate("document.querySelector('[role=timer]') === null && !document.getElementById('presentation-welcome-title')"), true);
  assert.equal(await admin.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.every(item => item.status === 'upcoming' && item.starts_at === null)`), true);
  pass("Start auction shows the first queued event even when the admin had selected a later event; bidding and timers stay closed");
  await presentation.call("Page.reload");
  await waitFor(presentation, "document.getElementById('presentation-event-title')?.textContent === 'Original Eames Lounge Chair'", "Started auction survives reload");
  pass("The first event stays on screen after reload");

  const queueBeforeSwitch = await admin.evaluate(`localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})`);
  await click(presentation, "Show QR code");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-welcome-title'))", "Return to QR welcome slide");
  assert.equal(await presentation.evaluate("!document.getElementById('presentation-event-title') && document.querySelector('[role=timer]') === null"), true);
  assert.equal(await admin.evaluate(`localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})`), queueBeforeSwitch);
  pass("Returning to the large QR slide leaves the auction queue and bidding state unchanged");
  for (const [width, height] of [[1920, 1080], [1280, 720], [390, 844]]) {
    await presentation.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await presentation.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await presentation.evaluate(`(() => {
      const qr = document.querySelector('img[alt^="Scan this QR"]').getBoundingClientRect();
      const button = document.querySelector('button[aria-label="Show event"]').getBoundingClientRect();
      return document.documentElement.scrollWidth <= innerWidth && qr.top >= 0 && qr.bottom <= innerHeight
        && button.left >= 0 && button.right <= innerWidth && button.top >= 0 && button.bottom <= innerHeight;
    })()`), true, `Returned QR slide and event switch fit ${width}x${height}`);
    await click(presentation, "Show event");
    await waitFor(presentation, "Boolean(document.getElementById('presentation-event-title'))", "Switch back to event");
    await click(presentation, "Show QR code");
    await waitFor(presentation, "Boolean(document.getElementById('presentation-welcome-title'))", "Switch back to QR");
    const screenshot = await presentation.call("Page.captureScreenshot", { format: "png" });
    await writeFile(new URL(`../qa/presentation-return-qr-${width}x${height}.png`, import.meta.url), Buffer.from(screenshot.data, "base64"));
    pass(`Returning between event and QR slide works at ${width}x${height}`);
  }
  await presentation.call("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await click(presentation, "Show event");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-event-title'))", "Event before start");

  await click(admin, "Start this event");
  await waitFor(admin, "Boolean(document.querySelector('[role=alertdialog]'))", "Start confirmation");
  await click(admin, "Start event", true);
  await waitFor(presentation, "document.querySelector('[role=timer]')?.getAttribute('aria-label')?.startsWith('Bidding starts in')", "Presentation countdown");
  const deadline = await admin.evaluate(`Date.parse(JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.find(item => item.id === 'demo-auction').starts_at)`);
  assert(deadline > Date.now() && deadline <= Date.now() + 15_000);
  pass("Start this event separately opens the synchronized 15-second countdown");
  await select(admin, "Limited Edition Floor Lamp");
  assert.equal(await admin.evaluate("[...document.querySelectorAll('button')].find(button => button.innerText.trim() === 'Show in presentation')?.disabled"), true);
  assert.equal(await presentation.evaluate("document.getElementById('presentation-event-title').textContent"), "Original Eames Lounge Chair");
  pass("Selecting another admin event cannot switch presentation during active bidding or its countdown");

  await waitFor(presentation, "document.querySelector('[role=timer]')?.getAttribute('aria-label')?.endsWith('seconds remaining')", "Bidding countdown ends", 20_000);
  await click(presentation, "Show QR code");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-welcome-title'))", "QR slide during live bidding");
  assert.equal(await admin.evaluate(`Date.parse(JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.find(item => item.id === 'demo-auction').starts_at)`), deadline);
  assert.equal(await admin.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.find(item => item.id === 'demo-auction').status`), "active");
  pass("The QR slide can be shown during live bidding without changing the event or timer");
  await select(admin, "Original Eames Lounge Chair");
  await click(admin, "End bidding");
  await waitFor(admin, "Boolean(document.querySelector('[role=alertdialog]'))", "End confirmation");
  await click(admin, "End bidding", true);
  await waitFor(presentation, `JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.find(item => item.id === 'demo-auction').status === 'ended'`, "Presentation receives bidding close");
  assert.equal(await presentation.evaluate("Boolean(document.getElementById('presentation-welcome-title'))"), true);
  await click(presentation, "Show event");
  await waitFor(presentation, "document.body.innerText.includes('Bidding closed')", "Presentation ends");
  assert.equal(await presentation.evaluate("document.getElementById('presentation-event-title').textContent"), "Original Eames Lounge Chair");
  pass("Ending a round keeps its final event on screen");

  await click(presentation, "Show QR code");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-welcome-title'))", "QR slide before next event");
  await select(admin, "Limited Edition Floor Lamp");
  await click(admin, "Show in presentation");
  await waitFor(presentation, `JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})).auctions.find(item => item.id === 'demo-auction-2').presentation_selected === true`, "Next event selection received");
  assert.equal(await presentation.evaluate("Boolean(document.getElementById('presentation-welcome-title'))"), true);
  await click(presentation, "Show event");
  await waitFor(presentation, "document.getElementById('presentation-event-title')?.textContent === 'Limited Edition Floor Lamp'", "Next preview");
  pass("The QR slide stays visible across event updates and Show event returns to the latest event");
  assert.equal(await presentation.evaluate("document.querySelector('[role=timer]') === null"), true);
  pass("After closing bidding the administrator can show the next upcoming event");
  await admin.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await pause(300);
  assert.equal(await admin.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  pass("The admin presentation control fits a 390-pixel mobile viewport");
  assert.deepEqual(failures, []);
} catch (error) {
  failures.push({ error: error.message });
  process.exitCode = 1;
} finally {
  await writeFile(new URL("../qa/presentation-welcome-results.json", import.meta.url), JSON.stringify({
    date: new Date().toISOString(), mode: "Isolated local demo browser; no Supabase service or production changes", results, failures,
  }, null, 2) + "\n");
  await browser.call("Target.disposeBrowserContext", { browserContextId });
  pages.forEach(page => page.socket.close());
  browser.socket.close();
}
console.log(JSON.stringify({ passed: results.length, failures }));
