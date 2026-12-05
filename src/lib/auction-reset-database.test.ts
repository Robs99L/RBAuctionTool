import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestAuctionDatabase } from "./test-auction-database";

const eventIds = [1, 2, 3].map(i => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const userId = "10000000-0000-4000-8000-000000000001";
type ResetResult = { deletedEventCount: number; deletedParticipantCount: number; deletedBidCount: number; deletedWinnerCount: number; imageUrls: string[] };

describe("complete auction reset in PostgreSQL", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec("begin");
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    for (const [index, id] of eventIds.entries()) {
      await db.query(`insert into public.auctions (id, title, status, starting_price, starts_at, image_url)
        values ($1, $2, 'upcoming', 0, null, $3)`, [id, `Event ${index + 1}`, index === 2 ? null : "https://test.supabase.co/storage/v1/object/public/product-images/shared/image.webp"]);
    }
    for (const id of eventIds.slice(0, 2)) {
      await db.query("select public.activate_auction($1)", [id]);
      await db.query("update public.auctions set starts_at = now() - interval '1 minute' where id = $1", [id]);
      const participant = (await db.query<{ id: string }>(`insert into public.participants (auction_id, user_id, username)
        values ($1, $2, 'Reset bidder') returning id`, [id, userId])).rows[0];
      await db.query("insert into private.participant_contacts (participant_id, email) values ($1, 'bidder@example.invalid')", [participant.id]);
      await db.query("insert into public.bids (auction_id, participant_id, amount) values ($1, $2, 50)", [id, participant.id]);
      if (id === eventIds[0]) {
        await db.query("select public.end_auction($1)", [id]);
        await db.query("select public.set_auction_winner_payment($1, $2, 'paid')", [id, participant.id]);
      }
    }
    await db.query("select * from public.consume_admin_login_attempt($1, false)", ["0".repeat(64)]);
  });
  afterEach(async () => { await db.exec("rollback"); });

  const reset = async (confirmation: string | null = "RESET") =>
    (await db.query<{ result: ResetResult }>("select public.reset_auction_data($1) as result", [confirmation])).rows[0].result;
  async function contentCounts() {
    return (await db.query<{ events: number; participants: number; contacts: number; bids: number; winners: number; payments: number; outbox: number }>(`select
      (select count(*)::int from public.auctions) as events,
      (select count(*)::int from public.participants) as participants,
      (select count(*)::int from private.participant_contacts) as contacts,
      (select count(*)::int from public.bids) as bids,
      (select count(*)::int from public.auction_winners) as winners,
      (select count(*)::int from private.auction_winner_payments) as payments,
      (select count(*)::int from private.auction_live_outbox) as outbox`)).rows[0];
  }

  it("lets only the server role remove all live, ended and upcoming data, including contacts/payments/outbox", async () => {
    await db.exec("set local role service_role");
    expect(await reset()).toEqual({ deletedEventCount: 3, deletedParticipantCount: 2, deletedBidCount: 2, deletedWinnerCount: 1,
      imageUrls: ["https://test.supabase.co/storage/v1/object/public/product-images/shared/image.webp"] });
    await db.exec("set local role postgres");
    expect(await contentCounts()).toEqual({ events: 0, participants: 0, contacts: 0, bids: 0, winners: 0, payments: 0, outbox: 0 });
    expect((await db.query("select id from auth.users")).rows).toHaveLength(1);
    expect((await db.query("select * from private.admin_login_attempts")).rows).toHaveLength(1);
    expect((await db.query("select * from private.auction_audit_log where action = 'deleted'")).rows).toHaveLength(3);
    expect((await db.query("select * from cron.job")).rows.length).toBeGreaterThan(0);
  });

  it("installs repeatedly without the optional Broadcast outbox and preserves data until confirmed", async () => {
    await db.exec(`drop function public.reset_auction_data(text);
      drop trigger bids_enqueue_live_event on public.bids;
      drop trigger participants_enqueue_live_event on public.participants;
      drop table private.auction_live_outbox;`);
    const migration = await readFile(new URL("../../supabase/migrations/20261202180422_reset_auction_data.sql", import.meta.url), "utf8");
    await db.exec(migration);
    await db.exec(migration);
    expect((await db.query<{ events: number; bids: number }>(`select
      (select count(*)::int from public.auctions) as events,
      (select count(*)::int from public.bids) as bids`)).rows[0]).toEqual({ events: 3, bids: 2 });

    await db.exec("set local role service_role");
    expect(await reset()).toMatchObject({ deletedEventCount: 3, deletedParticipantCount: 2,
      deletedBidCount: 2, deletedWinnerCount: 1 });
    await db.exec("set local role postgres");
    expect((await db.query("select id from public.auctions")).rows).toHaveLength(0);
    expect((await db.query("select id from auth.users")).rows).toHaveLength(1);
  });

  it.each([false, true])("reports the reset diagnostic and restores all data when database failure is %s", async failDeletion => {
    if (failDeletion) {
      await db.exec(`create function public.fail_reset_diagnostic() returns trigger language plpgsql as $$
        begin raise exception 'Diagnostic deletion failure'; end; $$;
        create trigger fail_reset_diagnostic before delete on public.auctions
          for each row execute function public.fail_reset_diagnostic();`);
    }
    const before = await contentCounts();
    const auditBefore = (await db.query("select * from private.auction_audit_log")).rows;
    const diagnostic = await readFile(new URL("../../supabase/check_reset_without_changes.sql", import.meta.url), "utf8");
    await db.exec("savepoint reset_diagnostic");
    await expect(db.exec(diagnostic)).rejects.toThrow(failDeletion
      ? "Reset-Pruefung [P0001]: Diagnostic deletion failure"
      : "Reset-Pruefung erfolgreich");
    await db.exec("rollback to savepoint reset_diagnostic; release savepoint reset_diagnostic");
    expect(await contentCounts()).toEqual(before);
    expect((await db.query("select * from private.auction_audit_log")).rows).toEqual(auditBefore);
    expect((await db.query<{ role: string }>("select current_user as role")).rows[0].role).toBe("postgres");
  });

  it.each(["", "reset", "DELETE", null])("rejects confirmation %s without changing any data", async confirmation => {
    const before = await contentCounts();
    await db.exec("savepoint rejected_reset");
    await expect(reset(confirmation)).rejects.toThrow("Type RESET");
    await db.exec("rollback to savepoint rejected_reset; release savepoint rejected_reset");
    expect(await contentCounts()).toEqual(before);
  });

  it.each(["anon", "authenticated"])("denies direct resets by the %s browser role", async role => {
    await db.exec(`set local role ${role}; savepoint rejected_reset`);
    await expect(reset()).rejects.toThrow("permission denied");
    await db.exec("rollback to savepoint rejected_reset; release savepoint rejected_reset; set local role postgres");
    expect((await contentCounts()).events).toBe(3);
  });

  it("rolls back all dependent deletions if deleting an event fails", async () => {
    await db.exec(`create function public.fail_test_reset() returns trigger language plpgsql as $$
      begin raise exception 'Test deletion failure'; end; $$;
      create trigger fail_test_reset before delete on public.auctions for each row execute function public.fail_test_reset();`);
    const before = await contentCounts();
    await db.exec("savepoint rejected_reset");
    await expect(reset()).rejects.toThrow("Test deletion failure");
    await db.exec("rollback to savepoint rejected_reset; release savepoint rejected_reset");
    expect(await contentCounts()).toEqual(before);
    expect((await db.query("select * from private.auction_audit_log where action = 'deleted'")).rows).toHaveLength(0);
  });

  it("can be repeated on an empty database and leaves a usable queue for a new auction", async () => {
    await reset();
    await db.query(`insert into private.auction_live_outbox (event)
      values (jsonb_build_object('kind', 'bid', 'record', jsonb_build_object('auction_id', $1::text)))`, [eventIds[0]]);
    expect(await reset()).toEqual({ deletedEventCount: 0, deletedParticipantCount: 0, deletedBidCount: 0, deletedWinnerCount: 0, imageUrls: [] });
    expect((await contentCounts()).outbox).toBe(0);
    const next = (await db.query<{ id: string }>("insert into public.auctions (title, starting_price) values ('New auction', 0) returning id")).rows[0];
    await db.exec("set local role service_role");
    expect((await db.query<{ id: string }>("select public.start_auction_presentation() as id")).rows[0].id).toBe(next.id);
  });
});
