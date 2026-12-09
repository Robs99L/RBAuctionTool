import ExcelJS from "exceljs";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuctionImportTemplate, parseAuctionImport } from "./auction-excel";
import { createTestAuctionDatabase } from "./test-auction-database";

const eventId = "00000000-0000-4000-8000-000000000001";

describe("event hosts in PostgreSQL", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec("begin");
    await db.query("insert into public.auctions (id, title, description, hosts, starting_price) values ($1, 'Dinner', 'For two', 'Anna; Max', 0)", [eventId]);
  });
  afterEach(async () => { await db.exec("rollback"); });

  it("persists imported hosts and exposes manual changes in the public dashboard", async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events")!;
    sheet.getCell("A2").value = "Workshop";
    sheet.getCell("J2").value = "Anna Müller; Max Schmidt";
    const parsed = await parseAuctionImport(new Uint8Array(await workbook.xlsx.writeBuffer()));
    if (!parsed.ok) throw new Error(parsed.error);
    await db.exec("set local role service_role");
    const imported = (await db.query<{ id: string; hosts: string }>(`
      insert into public.auctions (title, description, hosts, image_url, starting_price,
        minimum_increment, maximum_bid_difference, winner_count, timer_duration_seconds, currency, status)
      select title, description, hosts, image_url, starting_price, minimum_increment,
        maximum_bid_difference, winner_count, timer_duration_seconds, currency, status::public.auction_status
      from jsonb_to_recordset($1::jsonb) as row(title text, description text, hosts text, image_url text,
        starting_price numeric, minimum_increment numeric, maximum_bid_difference numeric,
        winner_count integer, timer_duration_seconds integer, currency text, status text)
      returning id, hosts`, [JSON.stringify(parsed.auctions)])).rows[0];
    expect(imported.hosts).toBe("Anna Müller; Max Schmidt");
    await db.query("update public.auctions set hosts = $2 where id = $1", [imported.id, "Lea"]);
    await db.exec("set local role anon");
    const snapshot = (await db.query<{ snapshot: { auction: { hosts: string; description: string } } }>(
      "select public.get_auction_dashboard($1) as snapshot", [imported.id])).rows[0].snapshot;
    expect(snapshot.auction).toMatchObject({ hosts: "Lea", description: "" });
  });

  it("copies hosts and retains server-only duplication permissions", async () => {
    await db.exec("set local role service_role");
    const copied = (await db.query<{ hosts: string; title: string }>("select * from public.duplicate_auction($1)", [eventId])).rows[0];
    expect(copied).toMatchObject({ hosts: "Anna; Max", title: "Dinner (copy)" });
    const permissions = (await db.query<{ guest: boolean; participant: boolean }>(`
      select has_function_privilege('anon', 'public.duplicate_auction(uuid)', 'execute') as guest,
        has_function_privilege('authenticated', 'public.duplicate_auction(uuid)', 'execute') as participant`)).rows[0];
    expect(permissions).toEqual({ guest: false, participant: false });
  });

  it("rejects hosts changes during bidding at the database boundary", async () => {
    await db.exec("set local role service_role");
    await db.query("select public.activate_auction($1)", [eventId]);
    await expect(db.query("update public.auctions set hosts = 'Lea' where id = $1", [eventId])).rejects.toThrow("Auction details cannot change");
  });

  it("allows correcting and clearing hosts after bidding ends", async () => {
    await db.exec("set local role service_role");
    await db.query("select public.activate_auction($1)", [eventId]);
    await db.query("update public.auctions set starts_at = now() - interval '1 minute' where id = $1", [eventId]);
    await db.query("select public.end_auction($1)", [eventId]);
    await db.query("update public.auctions set hosts = 'Lea' where id = $1", [eventId]);
    const cleared = (await db.query<{ hosts: string }>("update public.auctions set hosts = '' where id = $1 returning hosts", [eventId])).rows[0];
    expect(cleared.hosts).toBe("");
  });

  it.each(["anon", "authenticated"])("prevents %s browsers from changing hosts", async role => {
    await db.exec(`set local role ${role}`);
    await expect(db.query("update public.auctions set hosts = 'Lea' where id = $1", [eventId])).rejects.toThrow("permission denied");
  });

  it("enforces the hosts length for direct database writes", async () => {
    await expect(db.query("update public.auctions set hosts = $2 where id = $1", [eventId, "x".repeat(501)])).rejects.toThrow("auctions_hosts_length");
  });
});
