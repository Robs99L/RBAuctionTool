import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestAuctionDatabase } from "./test-auction-database";

const eventIds = [1, 2, 3].map(i => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const userId = "10000000-0000-4000-8000-000000000001";

describe("reopening a cleared event in PostgreSQL", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec("begin");
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    for (const [index, id] of eventIds.entries()) {
      await db.query(`insert into public.auctions (id, title, hosts, description, starting_price, image_url)
        values ($1, $2, 'Anna; Max', 'Keep details', 10, 'https://example.invalid/image.jpg')`, [id, `Event ${index + 1}`]);
      if (index >= 2) continue;
      await db.query("select public.activate_auction($1)", [id]);
      await db.query("update public.auctions set starts_at = now() - interval '1 minute' where id = $1", [id]);
      const participant = (await db.query<{ id: string }>(`insert into public.participants (auction_id, user_id, username)
        values ($1, $2, 'Bidder') returning id`, [id, userId])).rows[0];
      await db.query("insert into private.participant_contacts (participant_id, email) values ($1, 'bidder@example.invalid')", [participant.id]);
      await db.query("insert into public.bids (auction_id, participant_id, amount) values ($1, $2, $3)", [id, participant.id, 50 + index * 10]);
      if (index === 0) await db.query("select public.end_auction($1)", [id]);
    }
  });
  afterEach(async () => { await db.exec("rollback"); });

  const clear = (id: string | null = eventIds[0]) => db.query("select public.clear_auction_activity('DELETE', $1)", [id]);
  const reopen = (id: string | null = eventIds[0]) => db.query<Record<string, unknown>>("select * from public.reopen_auction($1)", [id]);
  const eventRows = async () => (await db.query<{ event: Record<string, unknown> }>("select to_jsonb(a) as event from public.auctions a order by id")).rows;

  it("returns a cleared ended event to upcoming and preserves its people/settings and another active event", async () => {
    await clear();
    const before = await eventRows();
    const participants = (await db.query("select * from public.participants order by id")).rows;
    const contacts = (await db.query("select * from private.participant_contacts order by participant_id")).rows;
    await db.exec("set local role service_role");
    const result = (await reopen()).rows[0];
    expect(result).toMatchObject({ id: eventIds[0], status: "upcoming", starts_at: null, ends_at: null,
      presentation_selected: before[0].event.presentation_selected, activity_revision: 1 });
    await db.exec("set local role postgres");
    const after = await eventRows();
    const settings = (row: { event: Record<string, unknown> }) => {
      const event = { ...row.event };
      for (const key of ["status", "starts_at", "ends_at", "updated_at"]) delete event[key];
      return event;
    };
    expect(settings(after[0])).toEqual(settings(before[0]));
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
    expect((await db.query("select * from public.participants order by id")).rows).toEqual(participants);
    expect((await db.query("select * from private.participant_contacts order by participant_id")).rows).toEqual(contacts);
    expect((await db.query("select * from public.auction_winners")).rows).toEqual([]);
    expect((await db.query("select * from public.get_auction_winner_report()")).rows).toEqual([]);
  });

  it("accepts new bids only after a separate start and its countdown, then records new winners", async () => {
    await clear();
    await reopen();
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await db.exec("set local role authenticated; savepoint countdown_bid");
    await expect(db.query("select * from public.place_bid($1, 70)", [eventIds[0]])).rejects.toThrow("not accepting bids");
    await db.exec("rollback to savepoint countdown_bid; release savepoint countdown_bid; set local role service_role");
    await db.query("select public.activate_auction($1)", [eventIds[0]]);
    const started = (await db.query<{ starts_at: string; status: string }>("select starts_at, status from public.auctions where id = $1", [eventIds[0]])).rows[0];
    expect(started.status).toBe("active");
    const countdown = Date.parse(started.starts_at) - Date.now();
    expect(countdown).toBeGreaterThan(10_000);
    expect(countdown).toBeLessThanOrEqual(15_000);
    await db.exec("set local role authenticated; savepoint countdown_bid");
    await expect(db.query("select * from public.place_bid($1, 70)", [eventIds[0]])).rejects.toThrow("not accepting bids");
    await db.exec("rollback to savepoint countdown_bid; release savepoint countdown_bid; set local role service_role");
    await db.query("update public.auctions set starts_at = now() - interval '1 minute' where id = $1", [eventIds[0]]);
    await db.exec("set local role authenticated");
    expect((await db.query("select * from public.place_bid($1, 70)", [eventIds[0]])).rows).toHaveLength(1);
    await db.exec("set local role service_role");
    await db.query("select public.end_auction($1)", [eventIds[0]]);
    expect((await db.query("select winning_amount from public.auction_winners where auction_id = $1", [eventIds[0]])).rows).toEqual([{ winning_amount: "70.00" }]);
  });

  it("also reopens after the global bids-and-participants deletion", async () => {
    await clear(null);
    await db.exec("set local role service_role");
    expect((await reopen()).rows[0]).toMatchObject({ status: "upcoming", starts_at: null, ends_at: null });
    expect((await db.query("select id from public.participants")).rows).toEqual([]);
  });

  it("rejects reopening until every selected-event bid has been deleted", async () => {
    const before = await eventRows();
    await db.exec("savepoint rejected_reopen");
    await expect(reopen()).rejects.toThrow("Delete all bids and winner data");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen");
    expect(await eventRows()).toEqual(before);
  });

  it.each([eventIds[1], eventIds[2], null])("rejects active, upcoming or missing event %s", async id => {
    await db.exec("savepoint rejected_reopen");
    await expect(reopen(id)).rejects.toThrow(id ? "Only an ended auction event" : "Auction event not found");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen");
  });

  it.each(["anon", "authenticated"])("denies direct reopening by the %s browser role", async role => {
    await clear();
    await db.exec(`set local role ${role}; savepoint rejected_reopen`);
    await expect(reopen()).rejects.toThrow("permission denied");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen; set local role postgres");
  });

  it("keeps lifecycle and rule protections even for direct server updates", async () => {
    await db.exec("savepoint rejected_reopen");
    await expect(db.query("update public.auctions set status = 'upcoming', starts_at = null, ends_at = null where id = $1", [eventIds[0]])).rejects.toThrow("Delete all bids");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen");
    await clear();
    await db.exec("savepoint rejected_reopen");
    await expect(db.query("update public.auctions set status = 'active' where id = $1", [eventIds[0]])).rejects.toThrow("Invalid auction status transition");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen; savepoint rejected_reopen");
    await expect(db.query("update public.auctions set status = 'upcoming', starts_at = null, ends_at = null, starting_price = 999 where id = $1", [eventIds[0]])).rejects.toThrow("Auction rules cannot change");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen");
  });

  it("rolls back reopening without changing another event when the reset fails", async () => {
    await clear();
    await db.exec(`create function public.fail_test_reopen() returns trigger language plpgsql as $$
      begin if old.status = 'ended' and new.status = 'upcoming' then raise exception 'Test reopen failure'; end if; return new; end; $$;
      create trigger fail_test_reopen before update on public.auctions for each row execute function public.fail_test_reopen();`);
    const before = await eventRows();
    await db.exec("savepoint rejected_reopen");
    await expect(reopen()).rejects.toThrow("Test reopen failure");
    await db.exec("rollback to savepoint rejected_reopen; release savepoint rejected_reopen");
    expect(await eventRows()).toEqual(before);
    expect((await db.query("select * from public.auction_winners")).rows).toEqual([]);
  });

  it("can install repeatedly without reopening or deleting existing data", async () => {
    const before = await eventRows();
    const migration = await readFile(new URL("../../supabase/migrations/20261214174342_reopen_without_start.sql", import.meta.url), "utf8");
    await db.exec(migration);
    await db.exec(migration);
    expect(await eventRows()).toEqual(before);
    expect((await db.query("select id from public.bids")).rows).toHaveLength(2);
  });
});
