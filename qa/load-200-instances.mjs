// 200 actual participant tabs, independent origins/sessions, native local sockets.
// No .env.local, production credentials, hosted services, or production writes.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { createAdminSessionToken } from "../src/lib/admin-session-token.ts";
import { createLocalAuctionGateway } from "./local-auction-gateway.mjs";

const require = createRequire(import.meta.url);
const repo = fileURLToPath(new URL("../", import.meta.url));
const users = Number(process.env.QA_USERS ?? 200);
assert(Number.isInteger(users) && users >= 10 && users <= 200);
const resultName = process.env.QA_RESULT_NAME ?? "load-200-instances-2026-12-07";
assert(/^[a-z0-9-]+$/.test(resultName));
const appPort = 3139, gatewayPort = 3140, debugPort = 9369;
const fixtureUrl = "https://auction-fixture.invalid";
const secret = "local-200-instance-admin-secret-only";
const profileBase = await fs.mkdtemp(path.join(os.tmpdir(), "rb-auction-200-"));
const children = [];
const tabs = [];
let gateway, browser, app;
const report = { started: new Date().toISOString(), passed: false, requestedParticipants: users,
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
  nextVersion: require("next/package.json").version,
  mode: "Isolated local production build, separate browser origins, real HTTP/WebSocket connections, real application SQL in PGlite",
  limits: ["Auth, PostgREST, Realtime and Cron use local adapters.",
    "PGlite serializes database requests on one connection; this is not a multi-connection Postgres load measurement.",
    "A production Webpack build and reduced-motion browser settings keep 200 tabs affordable on one computer.",
    "No measurement of hosted Supabase/Netlify quotas, anonymous IP limits or service throughput."],
  phases: [], failures: [], resources: [] };
const runtime = path.join(os.tmpdir(), `rb-auction-200-build-${report.sourceCommit.slice(0, 12)}`);
const keepBuild = process.env.QA_KEEP_BUILD === "true";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const round = value => Math.round(value * 100) / 100;
function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0);
}
function phase(name, details = {}) {
  report.phases.push({ name, at: new Date().toISOString(), ...details });
  console.log(JSON.stringify({ phase: name, ...details }));
}
function resource(label) {
  const entry = { label, freeGiB: round(os.freemem() / 2 ** 30), rssMiB: round(process.memoryUsage().rss / 2 ** 20) };
  report.resources.push(entry); return entry;
}
async function until(check, label, timeout = 90000) {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    if (await check()) return round(performance.now() - start);
    await pause(250);
  }
  throw new Error(`Timed out: ${label}`);
}
function runChild(args, cwd, env, label) {
  const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  child.on("error", error => { report.failures.push({ stage: label, error: error.message }); });
  return { child, output: () => output, done: new Promise((resolve, reject) => {
    child.on("exit", code => code === 0 ? resolve() : reject(new Error(`${label} exited ${code}: ${output.slice(-5000)}`)));
    child.on("error", reject);
  }) };
}

class CDP {
  constructor(socket) {
    this.socket = socket; this.sequence = 0; this.pending = new Map(); this.handlers = new Map();
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const request = this.pending.get(message.id); if (!request) return;
        this.pending.delete(message.id); clearTimeout(request.timer);
        if (message.error) request.reject(new Error(JSON.stringify(message.error)));
        else request.resolve(message.result);
      } else for (const handler of this.handlers.get(`${message.sessionId ?? ""}:${message.method}`) ?? []) handler(message.params);
    });
    socket.addEventListener("close", () => {
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("CDP connection closed")); }
      this.pending.clear();
    });
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true });
    });
    return new CDP(socket);
  }
  on(method, sessionId, handler) {
    const key = `${sessionId ?? ""}:${method}`;
    this.handlers.set(key, [...(this.handlers.get(key) ?? []), handler]);
  }
  call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 90000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async evaluate(sessionId, expression) {
    const value = await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (value.exceptionDetails) throw new Error(JSON.stringify(value.exceptionDetails));
    return value.result.value;
  }
}

function installLocalTransport(config) {
  const originalFetch = window.fetch.bind(window);
  const originalSocket = window.WebSocket;
  const gatewayOrigin = `http://${location.hostname}:${config.gatewayPort}`;
  window.__load200 = { rpcMs: [], userId: null, socketCreations: 0 };
  window.fetch = async (input, init) => {
    const inputUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const url = new URL(inputUrl, location.href);
    if (url.hostname !== config.fixtureHost) return originalFetch(input, init);
    const target = gatewayOrigin + url.pathname + url.search;
    const start = performance.now();
    const response = await originalFetch(input instanceof Request ? new Request(target, input) : target, init);
    if (url.pathname === "/auth/v1/signup" && response.ok) window.__load200.userId = (await response.clone().json()).user.id;
    if (url.pathname.endsWith("/place_bid")) window.__load200.rpcMs.push({ ms: performance.now() - start, status: response.status });
    return response;
  };
  window.WebSocket = class extends originalSocket {
    constructor(input, protocols) {
      const url = new URL(input);
      const local = url.hostname === config.fixtureHost;
      super(local ? `ws://${location.hostname}:${config.gatewayPort}${url.pathname}${url.search}` : input, protocols);
      if (local) window.__load200.socketCreations++;
    }
  };
}

async function createTab(name, pathname, admin = false) {
  const origin = `http://${name}.auction.localhost:${appPort}`;
  const { targetId } = await browser.call("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.call("Target.attachToTarget", { targetId, flatten: true });
  const tab = { name, origin, targetId, sessionId,
    call: (method, params) => browser.call(method, params, sessionId),
    evaluate: expression => browser.evaluate(sessionId, expression) };
  tabs.push(tab);
  await tab.call("Runtime.enable"); await tab.call("Page.enable"); await tab.call("Network.enable");
  await tab.call("Page.setBypassCSP", { enabled: true });
  await tab.call("Network.setBlockedURLs", { urls: ["https://*.supabase.co/*", "wss://*.supabase.co/*", "https://rbchristmasauction.netlify.app/*", "https://qr.fm/*"] });
  await tab.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await tab.call("Emulation.setDeviceMetricsOverride", { width: admin ? 1440 : 390, height: admin ? 900 : 844, deviceScaleFactor: 1, mobile: !admin });
  browser.on("Runtime.exceptionThrown", sessionId, event => report.failures.push({ view: name, error: event.exceptionDetails.exception?.description ?? event.exceptionDetails.text }));
  if (admin) {
    const cookie = await tab.call("Network.setCookie", { name: "auction_admin", value: createAdminSessionToken(secret), url: origin, httpOnly: true, sameSite: "Strict" });
    assert(cookie.success);
  }
  await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: `(${installLocalTransport})(${JSON.stringify({ gatewayPort, fixtureHost: new URL(fixtureUrl).hostname })})` });
  await tab.call("Page.navigate", { url: origin + pathname });
  return tab;
}
const nameFor = index => `Local Participant ${String(index + 1).padStart(3, "0")}`;
const readiness = "Boolean(document.querySelector('#username'))";
const bidderReady = "Boolean(document.querySelector('#bid-amount')) && !document.querySelector('#bid-amount').disabled && /\\blive\\b/i.test(document.body.innerText)";
const namesExpression = "Array.from(document.querySelectorAll('ol[aria-label] li')).map(li => (li.querySelector('p.wrap-anywhere') ?? li.querySelector('div strong'))?.textContent)";
const adminNamesExpression = "Array.from(document.querySelectorAll('ol[aria-label=\"Bid ranking\"] li')).map(li => li.querySelector('p span')?.textContent)";
const setInput = (selector, value) => `(() => { const input = document.querySelector(${JSON.stringify(selector)}); if (!input) throw new Error('Input missing'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(String(value))}); input.dispatchEvent(new Event('input', { bubbles: true })); })()`;

try {
  phase("Preparing an isolated build", resource("before build"));
  await fs.mkdir(runtime, { recursive: true });
  const runtimeInfo = await fs.lstat(runtime); assert(!runtimeInfo.isSymbolicLink());
  const runtimeResolved = await fs.realpath(runtime);
  assert.equal(path.dirname(runtimeResolved).toLowerCase(), (await fs.realpath(os.tmpdir())).toLowerCase());
  const files = execFileSync("git", ["ls-files", "-z", "src", "scripts", "supabase/migrations", "package.json", "package-lock.json", "next.config.mjs", "tsconfig.json", "postcss.config.mjs", "tailwind.config.ts", "AuctionTool.jpg", "RB Logo.png", "Roland Berger Charity Auction Pic.png"], { cwd: repo }).toString().split("\0").filter(Boolean);
  let reusableBuild = false;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(runtime, "local-build.json"), "utf8"));
    reusableBuild = manifest.sourceCommit === report.sourceCommit && manifest.fixtureUrl === fixtureUrl && manifest.nextVersion === report.nextVersion;
    await fs.stat(path.join(runtime, ".next", "BUILD_ID"));
  } catch { reusableBuild = false; }
  for (const file of reusableBuild ? [] : files) {
    const destination = path.join(runtime, file); await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(repo, file), destination);
  }
  try { await fs.symlink(path.join(repo, "node_modules"), path.join(runtime, "node_modules"), "junction"); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  assert.equal((await fs.realpath(path.join(runtime, "node_modules"))).toLowerCase(), (await fs.realpath(path.join(repo, "node_modules"))).toLowerCase());
  await assert.rejects(fs.stat(path.join(runtime, ".env.local")), { code: "ENOENT" });
  const env = { ...process.env, NEXT_PUBLIC_SUPABASE_URL: fixtureUrl,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "local-publishable-fixture-key-not-valid-for-any-project",
    SUPABASE_SERVICE_ROLE_KEY: "local-fixture-service-key-not-valid-for-any-project",
    ADMIN_SECRET: secret, NEXT_PUBLIC_BATCHED_REALTIME: "true", NEXT_PUBLIC_DEMO_MODE: "false", NEXT_TELEMETRY_DISABLED: "1" };
  const nextCli = require.resolve("next/dist/bin/next");
  if (!reusableBuild) {
    const build = runChild(["--use-system-ca", nextCli, "build", "--webpack"], runtime, env, "isolated production build");
    const buildProgress = setInterval(() => console.log(JSON.stringify({ phase: "Isolated build running", lastOutput: build.output().trim().split(/\r?\n/).slice(-2).join(" ") })), 20000);
    try { await build.done; } finally { clearInterval(buildProgress); }
    await fs.writeFile(path.join(runtime, "local-build.json"), JSON.stringify({ sourceCommit: report.sourceCommit, nextVersion: report.nextVersion, fixtureUrl }));
  }
  phase(reusableBuild ? "Reusing verified isolated fixture build" : "Production fixture build passed");
  gateway = await createLocalAuctionGateway(gatewayPort);
  const preload = path.join(profileBase, "local-fetch.mjs");
  await fs.writeFile(preload, `const original = globalThis.fetch; globalThis.fetch = (input, init) => {
    const address = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const url = new URL(address); if (url.hostname === 'auction-fixture.invalid') {
      const destination = 'http://127.0.0.1:${gatewayPort}' + url.pathname + url.search;
      return original(input instanceof Request ? new Request(destination, input) : destination, init);
    }
    if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) throw new Error('Nonlocal test request blocked');
    return original(input, init);
  };\n`);
  app = runChild(["--use-system-ca", "--import", pathToFileURL(preload).href, nextCli, "start", "--hostname", "127.0.0.1", "--port", String(appPort)], runtime, env, "isolated Next server");
  app.done.catch(error => { if (!report.finished) report.failures.push({ stage: "Next server", error: error.message }); });
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${appPort}`)).status === 200; } catch { return false; } }, "local Next server", 30000);
  const edge = process.env.QA_BROWSER_PATH ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const edgeChild = spawn(edge, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-default-apps", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--disable-site-isolation-trials", "--disable-features=IsolateOrigins,site-per-process", "--renderer-process-limit=4",
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    `--remote-debugging-port=${debugPort}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${path.join(profileBase, "browser")}`, "about:blank"],
    { windowsHide: true, stdio: "ignore" });
  children.push(edgeChild);
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).status === 200; } catch { return false; } }, "headless browser", 30000);
  browser = await CDP.connect((await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()).webSocketDebuggerUrl);
  const presentation = await createTab("presentation", "/presentation", true);
  const admin = await createTab("admin", "/admin", true);
  const participants = [];
  for (let offset = 0; offset < users; offset += 10) {
    const group = await Promise.all(Array.from({ length: Math.min(10, users - offset) }, (_, i) => createTab(`participant-${String(offset + i).padStart(3, "0")}`, "/")));
    participants.push(...group);
    await until(async () => (await Promise.all(group.map(tab => tab.evaluate(readiness)))).every(Boolean), `participant tabs ${offset + 1}-${participants.length}`, users === 10 ? 30000 : 90000);
    const resources = resource(`${participants.length} tabs`);
    phase("Participant tabs ready", { count: participants.length, ...resources });
    if (resources.freeGiB < 0.6) throw new Error("Stopped to avoid exhausting memory used by the user's other applications");
  }
  assert.equal(new Set(participants.map(tab => tab.origin)).size, users);
  await Promise.all(participants.map((tab, i) => tab.evaluate(setInput("#username", nameFor(i)) + ";" + setInput("#email", `local-${i}@example.invalid`))));
  const joinStarted = performance.now();
  await Promise.all(participants.map(tab => tab.evaluate("document.querySelector('#username').closest('form').requestSubmit()")));
  await until(async () => (await Promise.all(participants.map(tab => tab.evaluate(bidderReady)))).every(Boolean), "all 200 participants registered");
  const userIds = await Promise.all(participants.map(tab => tab.evaluate("window.__load200.userId")));
  assert(userIds.every(Boolean)); assert.equal(new Set(userIds).size, users);
  assert.equal(gateway.metrics.registrations, users);
  await until(() => gateway.presenceCount() === users + 2, "all 202 presence clients");
  const counters = () => Promise.all([admin, presentation].map(tab => tab.evaluate("document.querySelector('[data-online-count]')?.getAttribute('data-online-count')")));
  await until(async () => (await counters()).every(value => value === String(users + 2)), "both online counters");
  phase("Independent sessions and registration passed", { participants: users, nativeSockets: gateway.socketCount(), online: users + 2, joinWallMs: round(performance.now() - joinStarted) });

  const rounds = [i => 100 + i, () => 50, i => 100 + i, i => 1000 + i, () => 50];
  const bidRounds = [];
  for (let index = 0; index < rounds.length; index++) {
    const before = gateway.metrics.acceptedBids;
    await Promise.all(participants.map((tab, i) => tab.evaluate(setInput("#bid-amount", rounds[index](i)))));
    if (index === 4) {
      const reconnectClients = Math.min(20, users);
      const closedSockets = gateway.disconnectUsers(userIds.slice(0, reconnectClients));
      assert.equal(closedSockets, reconnectClients);
      phase("Forced local network disconnects", { clients: reconnectClients, closedSockets });
      await until(() => gateway.socketCount() <= users + 2 - reconnectClients, "disconnected sockets removed");
      await until(() => gateway.presenceCount() === users + 2, "disconnected clients restored presence");
      await until(async () => (await Promise.all(participants.map(tab => tab.evaluate(bidderReady)))).every(Boolean), "all clients synchronized before accepting new bids");
    }
    gateway.armBidGate(users);
    const start = performance.now();
    await Promise.all(participants.map(tab => tab.evaluate("document.querySelector('#bid-amount').closest('form').requestSubmit()")));
    await until(() => gateway.metrics.acceptedBids === before + users, `all round ${index + 1} bids persisted`);
    await until(async () => (await Promise.all(participants.map(tab => tab.evaluate(`${bidderReady} && document.body.innerText.includes('Your bid has been accepted.')`)))).every(Boolean), `all round ${index + 1} receipts`);
    const expectedLeader = nameFor(users - 1);
    const convergenceStart = performance.now();
    await until(async () => (await Promise.all(participants.map(tab => tab.evaluate(`(${namesExpression})[0]`)))).every(name => name === expectedLeader), `round ${index + 1} rankings`);
    const info = { round: index + 1, accepted: users, submissionToAllReceiptsMs: round(convergenceStart - start), allRankingsWallMs: round(performance.now() - start) };
    bidRounds.push(info); phase("Bid round passed", info);
    await pause(500);
  }
  report.bidRounds = bidRounds;
  const expectedNames = Array.from({ length: users }, (_, i) => nameFor(users - 1 - i));
  const observedNames = await Promise.all(participants.map(tab => tab.evaluate(namesExpression)));
  for (const names of observedNames) assert.deepEqual(names, expectedNames);
  await until(async () => (await admin.evaluate(adminNamesExpression)).length === users &&
    (await admin.evaluate(adminNamesExpression))[0] === expectedNames[0], "administrator ranking synchronized");
  assert.deepEqual(await admin.evaluate(adminNamesExpression), expectedNames);
  assert.deepEqual(await presentation.evaluate(namesExpression), expectedNames.slice(0, 10));
  const adminAmounts = await admin.evaluate("Array.from(document.querySelectorAll('ol[aria-label=\"Bid ranking\"] li > strong')).map(element=>Number(element.textContent.replace(/[^0-9.]/g,'')))");
  assert.deepEqual(adminAmounts, Array.from({ length: users }, (_, i) => 1000 + users - 1 - i));
  phase("Admin and presentation rankings passed", { adminRanks: users, presentationRanks: 10 });
  assert.equal(gateway.metrics.peakBidRequests, users);
  await until(() => gateway.presenceCount() === users + 2, "all disconnected clients rejoined");
  await until(async () => (await counters()).every(value => value === String(users + 2)), "presence restored after disconnects");
  phase("All rankings and reconnects consistent", { matchingParticipantRankings: users, peakSimultaneousBidRequests: gateway.metrics.peakBidRequests, socketsAfterRecovery: gateway.socketCount() });
  const finishStart = performance.now();
  await gateway.finishAuction();
  await until(async () => (await Promise.all(participants.map(tab => tab.evaluate("Boolean(document.querySelector('#bid-amount')?.disabled) && Boolean(document.querySelector('[role=dialog]'))")))).every(Boolean), "all participants received final result dialogs");
  const finalNames = await Promise.all(participants.map(tab => tab.evaluate(namesExpression)));
  for (const names of finalNames) assert.deepEqual(names, expectedNames);
  const winners = (await gateway.db.query("select * from public.get_auction_winner_report()")).rows;
  assert.equal(winners.length, 10);
  assert.deepEqual(winners.map(row => row.username), expectedNames.slice(0, 10));
  assert.deepEqual(winners.map(row => Number(row.winning_amount)), Array.from({ length: 10 }, (_, i) => 1000 + users - 1 - i));
  assert.equal(Number((await gateway.db.query("select count(*) as count from public.bids")).rows[0].count), users * rounds.length);
  const exported = await admin.evaluate("(async () => { const response = await fetch('/api/admin/export'); return {status:response.status,lines:(await response.text()).trim().split(/\\r?\\n/).length}; })()");
  assert.equal(exported.status, 200); assert.equal(exported.lines, 11);
  phase("Winner CSV export passed", { winners: exported.lines - 1 });
  phase("Final results passed", { finalDialogs: users, winners: 10, storedBids: users * rounds.length, finalResultWallMs: round(performance.now() - finishStart) });
  const clientTimings = (await Promise.all(participants.map(tab => tab.evaluate("window.__load200.rpcMs")))).flat();
  assert(clientTimings.every(entry => entry.status === 200)); assert.equal(clientTimings.length, users * rounds.length);
  assert.equal(gateway.errors.length, 0, JSON.stringify(gateway.errors));
  assert.equal(report.failures.length, 0, JSON.stringify(report.failures));
  report.clientBidRpcMs = { count: clientTimings.length, p50: percentile(clientTimings.map(entry => entry.ms), .5), p95: percentile(clientTimings.map(entry => entry.ms), .95), max: round(Math.max(...clientTimings.map(entry => entry.ms))) };
  report.gatewayRpcMs = Object.fromEntries(Object.entries(gateway.rpcDurations).map(([name, values]) => [name, { count: values.length, p50: percentile(values, .5), p95: percentile(values, .95), max: round(Math.max(...values)) }]));
  report.metrics = { ...gateway.metrics };
  report.passed = true;
} catch (error) {
  report.failures.push({ stage: "load test", error: error.stack ?? error.message });
  report.tabDiagnostics = await Promise.all(tabs.slice(0, 4).map(async tab => ({ name: tab.name,
    state: await tab.evaluate("({url:location.href,body:document.body?.innerText.slice(0,2500),inputs:Array.from(document.querySelectorAll('input')).map(input=>input.id),transport:window.__load200})").catch(error => ({ error: error.message })) })));
  if (app) report.serverOutput = app.output().slice(-4000);
  if (gateway) { report.metrics = { ...gateway.metrics }; report.gatewayErrors = [...gateway.errors]; }
  process.exitCode = 1;
} finally {
  report.finished = new Date().toISOString();
  resource("finish");
  if (browser) {
    await browser.call("Browser.close").catch(() => {});
    browser.socket.close();
  }
  for (const child of children) if (child.exitCode === null) child.kill();
  if (gateway) await gateway.close();
  const expectedParent = await fs.realpath(os.tmpdir());
  const resolved = await fs.realpath(profileBase);
  assert.equal(path.dirname(resolved).toLowerCase(), expectedParent.toLowerCase());
  assert(path.basename(resolved).startsWith("rb-auction-200-"));
  await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(error => { report.cleanupError = error.message; });
  if (!keepBuild) {
    const runtimeResolved = await fs.realpath(runtime);
    assert.equal(path.dirname(runtimeResolved).toLowerCase(), expectedParent.toLowerCase());
    assert(path.basename(runtimeResolved).startsWith("rb-auction-200-build-"));
    await fs.unlink(path.join(runtimeResolved, "node_modules")).catch(error => { if (error.code !== "ENOENT") throw error; });
    await fs.rm(runtimeResolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(error => { report.cleanupError = error.message; });
  }
  await fs.writeFile(path.join(repo, "qa", `${resultName}.json`), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
