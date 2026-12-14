import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodeAuctionBatch } from "./auction-broadcast";
import { createTestAuctionDatabase } from "./test-auction-database";

const auctionId = "00000000-0000-4000-8000-000000000001";
const userId = "10000000-0000-4000-8000-000000000001";
const participantId = "20000000-0000-4000-8000-000000000001";
const withoutManagedExtension = (sql: string) => sql.replace("create extension if not exists pg_cron with schema pg_catalog;", "");

describe("repeatable Broadcast installation", () => {
  let db: PGlite;
  let repair: string;
  beforeAll(async () => {
    repair = withoutManagedExtension(await readFile(new URL("../../supabase/migrations/20261214205526_repair_auction_broadcast_setup.sql", import.meta.url), "utf8"));
  });
  beforeEach(async () => {
    db = await createTestAuctionDatabase();
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    await db.query(`insert into public.auctions (id, title, status, starts_at, starting_price)
      values ($1, 'Keep this event', 'active', now() - interval '1 minute', 500)`, [auctionId]);
    await db.query(`insert into public.participants (id, auction_id, user_id, username)
      values ($1, $2, $3, 'Mia')`, [participantId, auctionId, userId]);
    await db.query("insert into private.participant_contacts (participant_id, email) values ($1, 'mia@example.invalid')", [participantId]);
    await db.query(`insert into public.bids (auction_id, participant_id, amount, created_at)
      values ($1, $2, 500, clock_timestamp() - interval '2 seconds')`, [auctionId, participantId]);
  }, 30_000);
  afterEach(async () => { await db?.close(); });

  async function snapshot() {
    const tables = ["public.auctions", "public.participants", "public.bids", "private.participant_contacts",
      "private.auction_live_outbox", "private.auction_live_publisher"];
    return Promise.all(tables.map(async table => (await db.query(`select to_jsonb(row) as record from ${table} as row order by to_jsonb(row)::text`)).rows));
  }
  async function removeComponents(includeOutbox = false) {
    await db.exec(`drop trigger bids_enqueue_live_event on public.bids;
      drop trigger participants_enqueue_live_event on public.participants;
      drop function private.enqueue_auction_live_event();
      drop function private.publish_auction_live_batch();
      drop policy auction_live_receive on realtime.messages;
      drop policy auction_live_no_client_send on realtime.messages;
      drop table private.auction_live_publisher;`);
    if (includeOutbox) await db.exec("drop table private.auction_live_outbox");
  }

  it("reproduces 42P07 from the original migration, then repairs repeatedly without changing data", async () => {
    const original = withoutManagedExtension(await readFile(new URL("../../supabase/migrations/20261112092653_batch_auction_broadcast.sql", import.meta.url), "utf8"));
    await expect(db.exec(original)).rejects.toMatchObject({ code: "42P07" });
    await db.exec("update private.auction_live_publisher set last_published_at = '2026-12-14T12:00:00Z'; update cron.job set active = false");
    await db.exec("create policy unrelated_receive on realtime.messages for select to authenticated using (topic = 'unrelated')");
    const before = await snapshot();
    const job = (await db.query<{ jobid: number; jobname: string; schedule: string; command: string }>(
      "select jobid, jobname, schedule, command from cron.job")).rows[0];
    await db.exec(repair);
    await db.exec(repair);
    expect(await snapshot()).toEqual(before);
    expect((await db.query("select jobid, jobname, schedule, command, active from cron.job")).rows).toEqual([{ ...job, active: true }]);
    expect((await db.query(`select tgname from pg_catalog.pg_trigger
      where tgname in ('bids_enqueue_live_event', 'participants_enqueue_live_event') order by tgname`)).rows)
      .toEqual([{ tgname: "bids_enqueue_live_event" }, { tgname: "participants_enqueue_live_event" }]);
    expect((await db.query("select policyname from pg_catalog.pg_policies where policyname = 'unrelated_receive'")).rows).toHaveLength(1);
  });

  it("completes a partial installation while retaining pending notifications and restoring publication", async () => {
    const before = await snapshot();
    await removeComponents();
    await db.exec(repair);
    const after = await snapshot();
    expect(after.slice(0, 5)).toEqual(before.slice(0, 5));
    expect((await db.query<{ count: number }>("select private.publish_auction_live_batch() as count")).rows[0].count).toBe(2);
    expect((await db.query("select * from private.auction_live_outbox")).rows).toEqual([]);
    const message = (await db.query<{ payload: unknown }>("select payload from realtime.messages")).rows[0];
    expect(decodeAuctionBatch(message.payload)).toHaveLength(2);
    expect(JSON.stringify(message.payload)).not.toContain("mia@example.invalid");
  });

  it("creates missing Broadcast objects without replaying existing bids and protects new notifications", async () => {
    const before = (await snapshot()).slice(0, 4);
    await removeComponents(true);
    await db.exec(repair);
    expect((await snapshot()).slice(0, 4)).toEqual(before);
    expect((await db.query("select * from private.auction_live_outbox")).rows).toEqual([]);
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
    await db.exec("set role authenticated");
    expect((await db.query("select * from public.place_bid($1, 550)", [auctionId])).rows).toHaveLength(1);
    await db.exec("reset role");
    expect((await db.query("select * from private.auction_live_outbox")).rows).toHaveLength(1);
    expect((await db.query("select * from public.bids")).rows).toHaveLength(2);
    const access = (await db.query(`select
      has_table_privilege('anon', 'private.auction_live_outbox', 'select') as anonymous_read,
      has_table_privilege('authenticated', 'private.auction_live_outbox', 'select') as participant_read,
      has_function_privilege('authenticated', 'private.publish_auction_live_batch()', 'execute') as participant_publish`)).rows[0];
    expect(access).toEqual({ anonymous_read: false, participant_read: false, participant_publish: false });
  });
});
