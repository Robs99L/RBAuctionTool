// Isolated local demo only; this never deletes hosted auction data.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createAdminSessionToken } from "../src/lib/admin-session-token.ts";
import { createDemoAuctionState, DEMO_STATE_KEY, DEMO_PARTICIPANT_KEY } from "../src/lib/demo-auction.ts";

const origin = process.env.QA_ORIGIN || "http://127.0.0.1:3118";
const debugOrigin = process.env.QA_DEBUG_ORIGIN || "http://127.0.0.1:9358";
const secret = process.env.QA_ADMIN_SECRET;
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin));
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(debugOrigin));
assert(secret?.length >= 16, "Use the isolated demo server’s ADMIN_SECRET");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

class CDP {
  pending = new Map();
  next = 0;
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      clearTimeout(call.timeout);
      if (message.error) call.reject(new Error(JSON.stringify(message.error)));
      else call.resolve(message.result);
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
state.auctions[0].presentation_selected = true;
state.auctions[1] = { ...state.auctions[1], status: "ended", starts_at: new Date().toISOString(), ends_at: new Date().toISOString() };
state.participants.push({ ...state.participants[0], id: "other-participant", auction_id: state.auctions[1].id });
state.bids.push({ ...state.bids[0], id: "other-bid", participant_id: "other-participant", auction_id: state.auctions[1].id });

async function page(path) {
  const { targetId } = await browser.call("Target.createTarget", { url: "about:blank", browserContextId });
  const target = (await (await fetch(`${debugOrigin}/json/list`)).json()).find(item => item.id === targetId);
  const client = await CDP.connect(target.webSocketDebuggerUrl);
  pages.push(client);
  await client.call("Runtime.enable");
  await client.call("Page.enable");
  await client.call("Network.setCookie", { name: "auction_admin", value: createAdminSessionToken(secret), url: origin, httpOnly: true, sameSite: "Strict" });
  await client.call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await client.call("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (!localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)})) {
      localStorage.setItem(${JSON.stringify(DEMO_STATE_KEY)}, ${JSON.stringify(JSON.stringify(state))});
      localStorage.setItem(${JSON.stringify(DEMO_PARTICIPANT_KEY)}, ${JSON.stringify(state.participants[0].id)});
    }` });
  await client.call("Page.navigate", { url: origin + path });
  return client;
}
async function waitFor(client, expression, label) {
  const start = Date.now();
  while (Date.now() - start < 45_000) {
    if (await client.evaluate(expression)) return;
    await pause(100);
  }
  throw new Error(`${label}: ${await client.evaluate("document.body?.innerText.slice(0, 1200)")}`);
}
async function click(client, label, dialog = false) {
  assert(await client.evaluate(`(() => {
    const root = ${dialog ? "document.querySelector('dialog[open]')" : "document"};
    const button = [...(root?.querySelectorAll('button') || [])].find(button => button.innerText.trim() === ${JSON.stringify(label)} && (!button.closest('dialog') || button.closest('dialog').open));
    if (!button || button.disabled) return false;
    button.click(); return true;
  })()`), `Enabled button: ${label}`);
}
async function confirm(client) {
  await client.evaluate(`(() => {
    const input = document.querySelector('dialog[open] input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'DELETE');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(client, "document.querySelector('dialog[open] button[type=submit]')?.disabled === false", "Confirmation enabled");
}
async function select(client, title) {
  assert(await client.evaluate(`(() => {
    const button = [...document.querySelectorAll('button[aria-pressed]')].find(button => button.querySelector('strong')?.textContent === ${JSON.stringify(title)});
    if (!button) return false;
    button.click(); return true;
  })()`));
}
const readState = client => client.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(DEMO_STATE_KEY)}))`);
const eventSettings = auctions => auctions.map(auction => {
  const settings = { ...auction };
  delete settings.activity_revision;
  return settings;
});
const pass = scenario => { results.push({ scenario, passed: true }); console.log(scenario); };

try {
  const admin = await page("/admin");
  const presentation = await page("/presentation");
  const participant = await page("/");
  await waitFor(admin, "document.body.innerText.includes('Delete bids & participants')", "Admin demo loaded");
  await waitFor(participant, "document.body.innerText.includes('Place bid')", "Participant room restored");
  await waitFor(presentation, "Boolean(document.getElementById('presentation-event-title')) && document.body.innerText.includes('Mia K.')", "Initial presentation bids");

  await click(admin, "Delete bids");
  await waitFor(admin, "Boolean(document.querySelector('dialog[open]'))", "Event deletion dialog");
  assert(await admin.evaluate("document.querySelector('dialog[open] button[type=submit]').disabled"));
  assert(await admin.evaluate("document.activeElement.textContent === 'Cancel'"));
  await click(admin, "Cancel", true);
  assert.deepEqual((await readState(admin)).bids, state.bids);
  pass("Cancellation and missing confirmation leave every bid unchanged");

  await click(admin, "Delete bids");
  await confirm(admin);
  await click(admin, "Delete bids", true);
  await waitFor(admin, "!document.querySelector('dialog[open]')", "Event dialog closed");
  const afterEvent = await readState(admin);
  assert.deepEqual(afterEvent.bids, [state.bids[3]]);
  assert.deepEqual(afterEvent.participants, state.participants);
  assert.deepEqual(eventSettings(afterEvent.auctions), state.auctions);
  await waitFor(presentation, "document.body.innerText.includes('No bids yet')", "Presentation cleared");
  assert(await participant.evaluate("document.body.innerText.includes('Place bid')"));
  pass("Event deletion preserves registrations, every event and the other event’s bids across tabs");

  await select(admin, state.auctions[1].title);
  assert(await admin.evaluate("[...document.querySelectorAll('button')].find(button => button.innerText.trim() === 'Reopen this event')?.disabled === true"));
  pass("An ended event with bids cannot be reopened");
  await select(admin, state.auctions[0].title);

  await admin.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await click(admin, "Delete bids & participants");
  await waitFor(admin, "Boolean(document.querySelector('dialog[open]'))", "Global deletion dialog");
  assert(await admin.evaluate(`(() => {
    const dialog = document.querySelector('dialog[open]').getBoundingClientRect();
    return dialog.left >= 0 && dialog.right <= innerWidth && dialog.top >= 0 && dialog.bottom <= innerHeight;
  })()`));
  await confirm(admin);
  await click(admin, "Delete bids & participants", true);
  await waitFor(admin, "!document.querySelector('dialog[open]')", "Global dialog closed");
  const afterAll = await readState(admin);
  assert.deepEqual(afterAll.bids, []);
  assert.deepEqual(afterAll.participants, []);
  assert.deepEqual(eventSettings(afterAll.auctions), state.auctions);
  await waitFor(participant, "Boolean(document.querySelector('input[type=email]'))", "Participant registration restored");
  assert.equal(await admin.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  pass("Mobile confirmation clears all bids and participants, preserves events and returns participants to registration");

  await select(admin, state.auctions[1].title);
  await click(admin, "Reopen this event");
  await waitFor(admin, "Boolean(document.querySelector('[role=alertdialog]'))", "Reopening confirmation");
  assert(await admin.evaluate("document.querySelector('[role=alertdialog]').innerText.includes('Choose Start this event separately')"));
  assert(await admin.evaluate(`(() => {
    const dialog = document.querySelector('[role=alertdialog]').getBoundingClientRect();
    return dialog.left >= 0 && dialog.right <= innerWidth && dialog.top >= 0 && dialog.bottom <= innerHeight;
  })()`));
  await click(admin, "Cancel");
  assert.deepEqual((await readState(admin)).auctions, afterAll.auctions);
  await click(admin, "Reopen this event");
  await click(admin, "Reopen event");
  await waitFor(admin, "!document.querySelector('[role=alertdialog]')", "Reopening completed");
  const reopened = await readState(admin);
  assert.equal(reopened.auctions[1].status, "upcoming");
  assert.equal(reopened.auctions[1].starts_at, null);
  assert.equal(reopened.auctions[1].ends_at, null);
  assert.equal(reopened.auctions[1].presentation_selected, afterAll.auctions[1].presentation_selected);
  assert.deepEqual(reopened.auctions[0], afterAll.auctions[0]);
  assert.deepEqual(reopened.auctions[2], afterAll.auctions[2]);
  assert.deepEqual(reopened.participants, []);
  assert.deepEqual(reopened.bids, []);
  await waitFor(admin, "[...document.querySelectorAll('button')].some(button => button.innerText.trim() === 'Start this event' && !button.disabled)", "Separate start available");
  assert(await admin.evaluate("document.body.innerText.includes('Event reopened. Choose Start this event')"));
  assert.equal(await presentation.evaluate("document.getElementById('presentation-event-title')?.innerText"), state.auctions[0].title);
  pass("Mobile reopening can be cancelled and returns the event to upcoming without changing the active event or presentation");

  await click(admin, "Start this event");
  await waitFor(admin, "Boolean(document.querySelector('[role=alertdialog]'))", "Separate start confirmation");
  assert(await admin.evaluate("document.querySelector('[role=alertdialog]').innerText.includes('15-second countdown')"));
  await click(admin, "Start event");
  await waitFor(admin, "!document.querySelector('[role=alertdialog]')", "Separate start completed");
  const started = await readState(admin);
  assert.equal(started.auctions[1].status, "active");
  assert.equal(started.auctions[1].presentation_selected, true);
  assert(Date.parse(started.auctions[1].starts_at) > Date.now());
  assert.equal(started.auctions[0].status, "ended");
  await waitFor(presentation, `document.getElementById('presentation-event-title')?.innerText === ${JSON.stringify(state.auctions[1].title)}`, "Reopened event on presentation");
  pass("A separate event start begins its countdown and updates the presentation after reopening");
} finally {
  await writeFile("qa/auction-activity-browser-results.json", JSON.stringify({ origin, results }, null, 2) + "\n");
  for (const page of pages) page.socket.close();
  await browser.call("Target.disposeBrowserContext", { browserContextId });
  browser.socket.close();
}
