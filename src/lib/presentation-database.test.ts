import type { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestAuctionDatabase } from "./test-auction-database";
import { selectPresentationAuction } from "./auction-queue";
import type { Auction } from "./types";

const firstId = "00000000-0000-4000-8000-000000000001";
const nextId = "00000000-0000-4000-8000-000000000002";
const lastId = "00000000-0000-4000-8000-000000000003";

describe("presentation selection in PostgreSQL", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec("begin");
    await db.query(`insert into public.auctions (id, title, status, sort_order, starting_price)
      values ($1, 'Finished event', 'ended', 1, 0), ($2, 'Preview event', 'upcoming', 2, 0),
             ($3, 'Other event', 'upcoming', 3, 0)`, [firstId, nextId, lastId]);
  });
  afterEach(async () => { await db.exec("rollback"); });
  const queue = async () => (await db.query<Auction>("select * from public.auctions order by sort_order")).rows;

  async function prepareWelcomeQueue() {
    await db.exec("truncate public.auctions cascade");
    await db.query(`insert into public.auctions (id, title, status, sort_order, starting_price)
      values ($1, 'First event', 'upcoming', 1, 10), ($2, 'Second event', 'upcoming', 2, 10)`, [firstId, nextId]);
  }

  async function expectRejectedQuery(sql: string, values: unknown[], message: string) {
    await db.exec("savepoint rejected_query");
    await expect(db.query(sql, values)).rejects.toThrow(message);
    await db.exec("rollback to savepoint rejected_query; release savepoint rejected_query");
  }

  async function applyWelcomeUpgrade() {
    await db.exec("drop function public.start_auction_presentation()");
    await db.exec(await readFile(new URL("../../supabase/migrations/20261202093015_start_auction_presentation.sql", import.meta.url), "utf8"));
  }

  it("upgrades a never-started queue from the legacy first-event selection to the welcome screen", async () => {
    await prepareWelcomeQueue();
    await db.query("select public.set_presentation_auction($1)", [firstId]);
    await applyWelcomeUpgrade();
    expect(selectPresentationAuction(await queue())).toBeNull();
    expect((await queue()).every(auction => auction.status === "upcoming" && auction.starts_at === null)).toBe(true);
  });

  it.each(["active", "ended"])("preserves an existing %s event when upgrading", async status => {
    if (status === "active") await db.query("select public.activate_auction($1)", [nextId]);
    else await db.query("select public.set_presentation_auction($1)", [firstId]);
    const displayed = selectPresentationAuction(await queue());
    await applyWelcomeUpgrade();
    expect(selectPresentationAuction(await queue())).toEqual(displayed);
  });

  it("registers before the auction starts, then previews the first event before activating its countdown", async () => {
    await prepareWelcomeQueue();
    expect(selectPresentationAuction(await queue())).toBeNull();
    const userId = "10000000-0000-4000-8000-000000000001";
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    await db.exec("set local role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await db.query("select * from public.join_auction_with_contact($1, $2, $3)", [firstId, "Early guest", "guest@example.com"]);
    await db.exec("set local role service_role");
    const result = (await db.query<{ id: string }>("select public.start_auction_presentation() as id")).rows[0];
    expect(result.id).toBe(firstId);
    expect(selectPresentationAuction(await queue())).toMatchObject({ id: firstId, status: "upcoming", starts_at: null, ends_at: null });
    await db.exec("set local role authenticated");
    await expectRejectedQuery("select * from public.place_bid($1, 20)", [firstId], "not accepting bids");
    await db.exec("set local role service_role");
    await db.query("select public.activate_auction($1)", [firstId]);
    expect(selectPresentationAuction(await queue())).toMatchObject({ id: firstId, status: "active" });
    const seconds = (await db.query<{ seconds: number }>(`select extract(epoch from
      (starts_at - clock_timestamp()))::float8 as seconds from public.auctions where id = $1`, [firstId])).rows[0].seconds;
    expect(seconds).toBeGreaterThan(13);
    expect(seconds).toBeLessThanOrEqual(15);
  });

  it("uses the saved queue order and rejects repeated starts without switching the preview", async () => {
    await prepareWelcomeQueue();
    await db.query("select public.reorder_auction($1, -1)", [nextId]);
    await db.exec("set local role service_role");
    await db.query("select public.start_auction_presentation()");
    expect(selectPresentationAuction(await queue())?.id).toBe(nextId);
    await expectRejectedQuery("select public.start_auction_presentation()", [], "already started");
    expect(selectPresentationAuction(await queue())?.id).toBe(nextId);
  });

  it("requires queued events and refuses to restart an auction with existing results", async () => {
    await db.exec("set local role service_role");
    await expectRejectedQuery("select public.start_auction_presentation()", [], "already started");
    await db.exec("reset role; truncate public.auctions cascade; set local role service_role");
    await expect(db.query("select public.start_auction_presentation()")).rejects.toThrow("Add an event");
  });

  it.each(["anon", "authenticated"])("denies starting the auction by the %s browser role", async role => {
    await prepareWelcomeQueue();
    await db.exec(`set local role ${role}`);
    await expect(db.query("select public.start_auction_presentation()")).rejects.toThrow("permission denied");
  });

  it("allows the server role to preview and switch events without opening bidding", async () => {
    await db.exec("set local role service_role");
    await db.query("select public.set_presentation_auction($1)", [nextId]);
    let auctions = await queue();
    expect(selectPresentationAuction(auctions)?.id).toBe(nextId);
    expect(auctions.find(auction => auction.id === nextId)).toMatchObject({ status: "upcoming", starts_at: null, ends_at: null });
    await db.query("select public.set_presentation_auction($1)", [lastId]);
    auctions = await queue();
    expect(auctions.filter(auction => auction.presentation_selected).map(auction => auction.id)).toEqual([lastId]);
    await db.query("select public.set_presentation_auction($1)", [firstId]);
    expect(selectPresentationAuction(await queue())?.id).toBe(firstId);
  });

  it("starts the displayed event with a 15-second countdown and retains it after ending", async () => {
    await db.exec("set local role service_role");
    await db.query("select public.set_presentation_auction($1)", [nextId]);
    await db.query("select public.activate_auction($1)", [nextId]);
    const countdown = (await db.query<{ seconds: number }>(`select extract(epoch from
      (starts_at - clock_timestamp()))::float8 as seconds from public.auctions where id = $1`, [nextId])).rows[0].seconds;
    expect(countdown).toBeGreaterThan(13);
    expect(countdown).toBeLessThanOrEqual(15);
    expect(selectPresentationAuction(await queue())).toMatchObject({ id: nextId, status: "active" });
    // Simulate the countdown having elapsed before ending the bidding round.
    await db.query("update public.auctions set starts_at = clock_timestamp() - interval '20 seconds' where id = $1", [nextId]);
    await db.query("select public.end_auction($1)", [nextId]);
    expect(selectPresentationAuction(await queue())).toMatchObject({ id: nextId, status: "ended", presentation_selected: true });
  });

  it("starting a different event replaces the preview and keeps the new result on screen", async () => {
    await db.query("select public.set_presentation_auction($1)", [lastId]);
    await db.query("select public.activate_auction($1)", [nextId]);
    expect((await queue()).filter(auction => auction.presentation_selected).map(auction => auction.id)).toEqual([nextId]);
    await db.query("update public.auctions set starts_at = clock_timestamp() - interval '20 seconds' where id = $1", [nextId]);
    await db.query("select public.end_auction($1)", [nextId]);
    expect(selectPresentationAuction(await queue())?.id).toBe(nextId);
  });

  it("rejects switching during an active event, including its countdown", async () => {
    await db.query("select public.activate_auction($1)", [nextId]);
    await expect(db.query("select public.set_presentation_auction($1)", [lastId])).rejects.toThrow("End bidding");
  });

  it("rejects a missing event and browser attempts to control the presentation", async () => {
    const grants = (await db.query<{ anonymous: boolean; authenticated: boolean; server: boolean }>(`select
      has_function_privilege('anon', 'public.set_presentation_auction(uuid)', 'execute') as anonymous,
      has_function_privilege('authenticated', 'public.set_presentation_auction(uuid)', 'execute') as authenticated,
      has_function_privilege('service_role', 'public.set_presentation_auction(uuid)', 'execute') as server`)).rows[0];
    expect(grants).toEqual({ anonymous: false, authenticated: false, server: true });
    await expect(db.query("select public.set_presentation_auction($1)", ["00000000-0000-4000-8000-000000000099"])).rejects.toThrow("not found");
  });

  it.each(["anon", "authenticated"])("denies presentation changes by the %s browser role", async role => {
    await db.exec(`set local role ${role}`);
    await expect(db.query("select public.set_presentation_auction($1)", [nextId])).rejects.toThrow("permission denied");
  });

  it("enforces a single selected event even for direct database updates", async () => {
    await db.query("select public.set_presentation_auction($1)", [nextId]);
    await expect(db.query("update public.auctions set presentation_selected = true where id = $1", [lastId])).rejects.toThrow("auctions_one_presentation_idx");
  });

  it("rejects bids on a previewed upcoming event", async () => {
    const userId = "10000000-0000-4000-8000-000000000001";
    await db.query("select public.set_presentation_auction($1)", [nextId]);
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    await db.query("insert into public.participants (auction_id, user_id, username) values ($1, $2, 'Preview bidder')", [nextId, userId]);
    await db.exec("set local role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await expect(db.query("select * from public.place_bid($1, 10)", [nextId])).rejects.toThrow("not accepting bids");
  });
});
