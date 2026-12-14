import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ClearAuctionActivityResult } from "./auction-activity";
import { createTestAuctionDatabase } from "./test-auction-database";

const eventIds = [1, 2, 3].map(i => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const userId = "10000000-0000-4000-8000-000000000001";

describe("activity deletion with preserved events in PostgreSQL", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec("begin");
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    for (const [index, id] of eventIds.entries()) {
      await db.query(`insert into public.auctions (id, title, description, hosts, starting_price, image_url)
        values ($1, $2, 'Keep description', 'Keep hosts', 10, 'https://example.invalid/image.jpg')`, [id, `Event ${index + 1}`]);
      if (index < 2) {
        await db.query("select public.activate_auction($1)", [id]);
        await db.query("update public.auctions set starts_at = now() - interval '1 minute' where id = $1", [id]);
      }
      const participant = (await db.query<{ id: string }>(`insert into public.participants (auction_id, user_id, username)
        values ($1, $2, 'Activity bidder') returning id`, [id, userId])).rows[0];
      await db.query("insert into private.participant_contacts (participant_id, email) values ($1, 'bidder@example.invalid')", [participant.id]);
      if (index < 2) {
        await db.query("insert into public.bids (auction_id, participant_id, amount) values ($1, $2, 50)", [id, participant.id]);
      }
      if (index === 0) {
        await db.query("select public.end_auction($1)", [id]);
        await db.query("select public.set_auction_winner_payment($1, $2, 'paid')", [id, participant.id]);
      }
    }
  });
  afterEach(async () => { await db.exec("rollback"); });

  const clear = async (auctionId: string | null = null, confirmation: string | null = "DELETE") =>
    (await db.query<{ result: ClearAuctionActivityResult }>("select public.clear_auction_activity($1, $2) as result", [confirmation, auctionId])).rows[0].result;
  const events = async () => (await db.query("select to_jsonb(a) - 'updated_at' - 'activity_revision' as event from public.auctions a order by id")).rows;
  const activity = async () => {
    const result: Record<string, unknown[]> = {};
    for (const table of ["public.participants", "private.participant_contacts", "public.bids", "public.auction_winners", "private.auction_winner_payments", "private.auction_live_outbox"]) {
      result[table] = (await db.query(`select * from ${table}`)).rows;
    }
    return result;
  };

  it("clears all registrations, contacts, bids, winners and payments while keeping every event and Auth user", async () => {
    const before = await events();
    await db.exec("set local role service_role");
    expect(await clear()).toEqual({ deletedParticipantCount: 3, deletedBidCount: 2, deletedWinnerCount: 1 });
    await db.exec("set local role postgres");
    expect(await events()).toEqual(before);
    for (const rows of Object.values(await activity())) expect(rows).toHaveLength(0);
    expect((await db.query("select id from auth.users")).rows).toHaveLength(1);
    expect((await db.query("select activity_revision from public.auctions")).rows).toEqual([{ activity_revision: 1 }, { activity_revision: 1 }, { activity_revision: 1 }]);
    expect((await db.query("select * from private.auction_audit_log where action = 'deleted'")).rows).toHaveLength(0);
    expect((await db.query<{ total_bid_amount: string }>("select * from public.get_auction_donation_totals()")).rows.every(row => Number(row.total_bid_amount) === 0)).toBe(true);
  });

  it.each([0, 1, 2])("clears only event %i bids and related results, preserving all registrations and other event data", async index => {
    const beforeEvents = await events();
    const before = await activity();
    await db.exec("set local role service_role");
    expect(await clear(eventIds[index])).toEqual({ deletedParticipantCount: 0, deletedBidCount: index < 2 ? 1 : 0, deletedWinnerCount: index === 0 ? 1 : 0 });
    await db.exec("set local role postgres");
    expect(await events()).toEqual(beforeEvents);
    const after = await activity();
    expect(after["public.participants"]).toEqual(before["public.participants"]);
    expect(after["private.participant_contacts"]).toEqual(before["private.participant_contacts"]);
    for (const table of ["public.bids", "public.auction_winners", "private.auction_winner_payments"]) {
      expect(after[table]).toEqual(before[table].filter(row => (row as { auction_id: string }).auction_id !== eventIds[index]));
    }
    expect(after["private.auction_live_outbox"]).toEqual(before["private.auction_live_outbox"].filter(row =>
      (row as { event: { record: { auction_id: string } } }).event.record.auction_id !== eventIds[index]));
    expect((await db.query<{ activity_revision: number }>("select activity_revision from public.auctions where id = $1", [eventIds[index]])).rows[0].activity_revision).toBe(1);
  });

  it("lets existing participants place new bids after an active event clear", async () => {
    await clear(eventIds[1]);
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await db.exec("set local role authenticated");
    expect((await db.query<{ amount: string }>("select * from public.place_bid($1, 60)", [eventIds[1]])).rows[0].amount).toBe("60.00");
  });

  it("allows fresh registration and bidding in the preserved active event after clearing everyone", async () => {
    await clear();
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await db.exec("set local role authenticated");
    expect((await db.query("select * from public.join_auction_with_contact($1, 'New bidder', 'new@example.invalid')", [eventIds[1]])).rows).toHaveLength(1);
    expect((await db.query("select * from public.place_bid($1, 60)", [eventIds[1]])).rows).toHaveLength(1);
  });

  it.each(["", "delete", "RESET", null])("requires confirmation %s without changing any data", async confirmation => {
    const before = await activity();
    await db.exec("savepoint rejected_clear");
    await expect(clear(null, confirmation)).rejects.toThrow("Type DELETE");
    await db.exec("rollback to savepoint rejected_clear; release savepoint rejected_clear");
    expect(await activity()).toEqual(before);
  });

  it.each(["anon", "authenticated"])("denies direct deletion by the %s browser role", async role => {
    await db.exec(`set local role ${role}; savepoint rejected_clear`);
    await expect(clear()).rejects.toThrow("permission denied");
    await db.exec("rollback to savepoint rejected_clear; release savepoint rejected_clear; set local role postgres");
    expect((await activity())["public.bids"]).toHaveLength(2);
  });

  it("rejects a missing event without deleting other events’ activity", async () => {
    const before = await activity();
    await db.exec("savepoint rejected_clear");
    await expect(clear("00000000-0000-4000-8000-000000000099")).rejects.toThrow("Auction event not found");
    await db.exec("rollback to savepoint rejected_clear; release savepoint rejected_clear");
    expect(await activity()).toEqual(before);
  });

  it("rolls back winner, payment and bid deletions together on failure", async () => {
    await db.exec(`create function public.fail_test_activity_clear() returns trigger language plpgsql as $$
      begin raise exception 'Test activity deletion failure'; end; $$;
      create trigger fail_test_activity_clear before delete on public.bids for each row execute function public.fail_test_activity_clear();`);
    const before = await activity();
    const beforeEvents = await events();
    await db.exec("savepoint rejected_clear");
    await expect(clear()).rejects.toThrow("Test activity deletion failure");
    await db.exec("rollback to savepoint rejected_clear; release savepoint rejected_clear");
    expect(await activity()).toEqual(before);
    expect(await events()).toEqual(beforeEvents);
  });

  it("can repeat the deletion and install the migration without deleting data", async () => {
    const before = await activity();
    const migration = await readFile(new URL("../../supabase/migrations/20261214165456_clear_auction_activity.sql", import.meta.url), "utf8");
    await db.exec(migration);
    await db.exec(migration);
    expect(await activity()).toEqual(before);
    await clear();
    expect(await clear()).toEqual({ deletedParticipantCount: 0, deletedBidCount: 0, deletedWinnerCount: 0 });
    expect((await events()).length).toBe(3);
  });
});
