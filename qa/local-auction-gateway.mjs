// Disposable local adapters for Auth, PostgREST, Realtime and Cron.
// The application SQL is real; PGlite serializes database work on one connection.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { createTestAuctionDatabase } from "../src/lib/test-auction-database.ts";

const require = createRequire(import.meta.url);
const WebSocket = require("next/dist/compiled/ws");
const fixtureServiceKey = "local-fixture-service-key-not-valid-for-any-project";

export async function createLocalAuctionGateway(port) {
  assert(Number.isInteger(port) && port > 1024);
  const db = await createTestAuctionDatabase();
  const auctionId = crypto.randomUUID();
  await db.query(`insert into public.auctions
    (id, title, starting_price, minimum_increment, winner_count, status, starts_at,
     timer_duration_seconds, presentation_selected)
    values ($1, 'Local 200 participant test', 20, 1, 10, 'active', now() - interval '1 minute', 3600, true)`, [auctionId]);
  const users = new Map();
  const sockets = new Set();
  const rpcDurations = {};
  const errors = [];
  const metrics = { httpRequests: 0, activeRequests: 0, peakRequests: 0,
    activeBidRequests: 0, peakBidRequests: 0, acceptedBids: 0, registrations: 0,
    peakSockets: 0, socketConnections: 0, broadcastFrames: 0, batchCount: 0, authUsers: 0, routeCounts: {} };
  let gate = null;
  let closing = false;
  let flushBusy = false;
  let presenceTimer = null;

  function token(user) {
    return [Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ sub: user.id, aud: "authenticated", role: "authenticated",
        exp: Math.floor(Date.now() / 1000) + 7200 })).toString("base64url"), "local-fixture"].join(".");
  }
  function userFromToken(value) {
    try { return users.get(JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub); }
    catch { return undefined; }
  }
  function session(user) {
    return { access_token: token(user), refresh_token: user.id, token_type: "bearer",
      expires_in: 7200, expires_at: Math.floor(Date.now() / 1000) + 7200, user };
  }
  async function asRole(user, service, operation) {
    return db.transaction(async tx => {
      await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user?.id ?? ""]);
      await tx.exec(`set local role ${service ? "service_role" : user ? "authenticated" : "anon"}`);
      return operation(tx);
    });
  }
  const rpc = {
    get_auction_dashboard: { sql: "select public.get_auction_dashboard($1) as value", keys: ["p_auction_id"], scalar: true },
    get_my_participant_with_contact: { sql: "select * from public.get_my_participant_with_contact($1)", keys: ["p_auction_id"] },
    get_my_auction_identity_with_contact: { sql: "select * from public.get_my_auction_identity_with_contact()", keys: [] },
    join_auction_with_contact: { sql: "select * from public.join_auction_with_contact($1, $2, $3)", keys: ["p_auction_id", "p_username", "p_email"] },
    place_bid: { sql: "select * from public.place_bid($1, $2)", keys: ["p_auction_id", "p_amount"] },
    get_auction_admin_bids: { sql: "select * from public.get_auction_admin_bids($1)", keys: ["p_auction_id"] },
    get_auction_donation_totals: { sql: "select * from public.get_auction_donation_totals()", keys: [] },
    get_auction_winner_report: { sql: "select * from public.get_auction_winner_report()", keys: [] },
  };
  function armBidGate(count) {
    assert(!gate, "Previous bid gate must be released");
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    const state = { count, arrived: 0, promise, release, timeout: null };
    state.timeout = setTimeout(() => {
      errors.push({ stage: "bid gate", error: `Only ${state.arrived}/${count} simultaneous requests arrived` });
      state.release(); if (gate === state) gate = null;
    }, 60000);
    gate = state;
  }

  const server = createServer(async (request, response) => {
    assert(["127.0.0.1", "::1"].includes(request.socket.remoteAddress));
    metrics.httpRequests++; metrics.activeRequests++;
    metrics.peakRequests = Math.max(metrics.peakRequests, metrics.activeRequests);
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    const routeKey = `${request.method} ${url.pathname}`;
    metrics.routeCounts[routeKey] = (metrics.routeCounts[routeKey] ?? 0) + 1;
    const name = url.pathname.startsWith("/rest/v1/rpc/") ? url.pathname.split("/").at(-1) : null;
    const bidRequest = name === "place_bid" && request.method === "POST";
    if (bidRequest) {
      metrics.activeBidRequests++;
      metrics.peakBidRequests = Math.max(metrics.peakBidRequests, metrics.activeBidRequests);
    }
    const started = performance.now();
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Access-Control-Allow-Headers", request.headers["access-control-request-headers"] ??
      "authorization,apikey,content-type,x-client-info,x-supabase-api-version,prefer,accept-profile,content-profile");
    response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");
    try {
      if (request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const bearer = request.headers.authorization?.replace(/^Bearer /i, "") ?? "";
      const user = userFromToken(bearer);
      const service = bearer === fixtureServiceKey;
      let result;
      if (url.pathname === "/auth/v1/signup" && request.method === "POST") {
        const user = { id: crypto.randomUUID(), aud: "authenticated", role: "authenticated", is_anonymous: true,
          app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() };
        await db.query("insert into auth.users (id) values ($1)", [user.id]);
        users.set(user.id, user); metrics.authUsers++;
        result = session(user);
      } else if (url.pathname === "/auth/v1/user") {
        assert(user, "Unknown local test session"); result = user;
      } else if (url.pathname === "/auth/v1/token") {
        const restored = users.get(body.refresh_token); assert(restored); result = session(restored);
      } else if (url.pathname === "/auth/v1/logout") result = {};
      else if (url.pathname === "/rest/v1/auctions" && request.method === "GET") {
        result = await asRole(user, service, async tx => (await tx.query("select * from public.auctions order by sort_order")).rows);
      } else if (name && rpc[name] && request.method === "POST") {
        if (bidRequest && gate) {
          const state = gate; state.arrived++;
          if (state.arrived === state.count) { clearTimeout(state.timeout); gate = null; state.release(); }
          await state.promise;
        }
        const spec = rpc[name];
        const rows = await asRole(user, service, async tx => (await tx.query(spec.sql, spec.keys.map(key => body[key]))).rows);
        result = spec.scalar ? rows[0].value : rows;
        if (bidRequest) metrics.acceptedBids++;
        if (name === "join_auction_with_contact") metrics.registrations++;
      } else throw new Error(`Unsupported local fixture route: ${request.method} ${url.pathname}`);
      response.end(JSON.stringify(result));
    } catch (error) {
      errors.push({ route: url.pathname, error: error.message });
      response.writeHead(400);
      response.end(JSON.stringify({ code: error.code ?? "LOCAL_FIXTURE_ERROR", message: error.message, details: null, hint: null }));
    } finally {
      if (name && request.method === "POST") (rpcDurations[name] ??= []).push(performance.now() - started);
      metrics.activeRequests--; if (bidRequest) metrics.activeBidRequests--;
    }
  });
  const wss = new WebSocket.Server({ server });
  function send(socket, value) { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); }
  function presenceState() {
    const state = {};
    for (const socket of sockets) for (const channel of socket.channels.values()) {
      if (!channel.presence) continue;
      const key = channel.presenceKey;
      (state[key] ??= { metas: [] }).metas.push({ phx_ref: channel.presenceRef, ...channel.presence });
    }
    return state;
  }
  function publishPresence() {
    if (closing || presenceTimer) return;
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      const state = presenceState();
      for (const socket of sockets) for (const [topic, channel] of socket.channels) {
        if (topic === "realtime:auction-online") send(socket, [channel.join, null, topic, "presence_state", state]);
      }
    }, 100);
  }
  wss.on("connection", socket => {
    sockets.add(socket); socket.channels = new Map();
    metrics.socketConnections++;
    metrics.peakSockets = Math.max(metrics.peakSockets, sockets.size);
    socket.on("message", raw => {
      try {
        const [join, ref, topic, event, payload] = JSON.parse(raw.toString());
        const reply = value => send(socket, [join, ref, topic, "phx_reply", { status: "ok", response: value }]);
        if (event === "phx_join") {
          const user = userFromToken(payload.access_token ?? "");
          if (user) socket.userId = user.id;
          const bindings = (payload.config?.postgres_changes ?? []).map((binding, i) => ({ ...binding, id: i + 1 }));
          socket.channels.set(topic, { join, bindings, presenceKey: payload.config?.presence?.key });
          reply({ postgres_changes: bindings });
        } else if (event === "presence" && payload.event === "track") {
          const channel = socket.channels.get(topic);
          channel.presence = payload.payload; channel.presenceRef = crypto.randomUUID();
          reply({}); publishPresence();
        } else if (event === "phx_leave") { socket.channels.delete(topic); reply({}); publishPresence(); }
        else if (event === "heartbeat") reply({});
      } catch (error) { errors.push({ stage: "websocket protocol", error: error.message }); }
    });
    socket.on("close", () => { sockets.delete(socket); publishPresence(); });
    socket.on("error", error => { if (!closing) errors.push({ stage: "websocket", error: error.message }); });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  async function flush() {
    if (closing || flushBusy) return;
    flushBusy = true;
    try {
      await db.query("select private.publish_auction_live_batch()");
      const messages = (await db.query("delete from realtime.messages where true returning payload, event, topic")).rows;
      for (const message of messages) {
        metrics.batchCount++;
        for (const socket of sockets) {
          const topic = `realtime:${message.topic}`; const channel = socket.channels.get(topic);
          if (!channel) continue;
          send(socket, [channel.join, null, topic, "broadcast", { event: message.event, payload: message.payload }]);
          metrics.broadcastFrames++;
        }
      }
    } catch (error) { errors.push({ stage: "local Cron publisher", error: error.message }); }
    finally { flushBusy = false; }
  }
  const publisher = setInterval(() => { void flush(); }, 1000);
  async function finishAuction() {
    await db.query("select public.end_auction($1)", [auctionId]);
    const record = (await db.query("select * from public.auctions where id = $1", [auctionId])).rows[0];
    for (const socket of sockets) for (const [topic, channel] of socket.channels) {
      const ids = channel.bindings.filter(binding => binding.table === "auctions").map(binding => binding.id);
      if (ids.length) send(socket, [channel.join, null, topic, "postgres_changes", { ids, data: {
        schema: "public", table: "auctions", type: "UPDATE", commit_timestamp: new Date().toISOString(),
        columns: Object.keys(record).map(name => ({ name, type: "text" })), record, old_record: {}, errors: null,
      } }]);
    }
  }
  return { db, auctionId, metrics, rpcDurations, errors, fixtureServiceKey, armBidGate, finishAuction,
    socketCount: () => sockets.size, presenceCount: () => Object.keys(presenceState()).length,
    disconnectUsers(ids) {
      let count = 0;
      for (const socket of sockets) if (ids.includes(socket.userId)) { socket.terminate(); count++; }
      return count;
    },
    async close() {
      closing = true; clearInterval(publisher); if (presenceTimer) clearTimeout(presenceTimer);
      if (gate) { clearTimeout(gate.timeout); gate.release(); gate = null; }
      for (const socket of sockets) socket.terminate();
      await new Promise(resolve => server.close(resolve));
      while (flushBusy) await new Promise(resolve => setTimeout(resolve, 50));
      await db.close();
    },
  };
}
