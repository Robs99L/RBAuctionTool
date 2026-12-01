import type { PGlite } from "@electric-sql/pglite";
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
