import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuctionImportTemplate, parseAuctionImport } from "../src/lib/auction-excel";
import { createTestAuctionDatabase } from "../src/lib/test-auction-database";

describe("Excel queue persistence audit", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30000);
  afterAll(async () => { await db?.close(); });

  it("checks the installed reset guard without deleting any event", async () => {
    const sql = await readFile(new URL("../supabase/audit_reset_read_only.sql", import.meta.url), "utf8");
    const before = (await db.query("select count(*) from public.auctions")).rows;
    expect((await db.query(sql)).rows[0]).toEqual({
      reset_installed: true, latest_delete_guard_fix_installed: true,
      server_can_reset: true, anonymous_can_reset: false, participant_can_reset: false,
      broadcast_outbox_installed: true,
    });
    expect((await db.query("select count(*) from public.auctions")).rows).toEqual(before);
  });

  it.each([30, 500])("imports %s events in one database insert with correct queue order and rules", async count => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events")!;
    for (let i = 0; i < count; i++) {
      const row = i + 2;
      sheet.getCell(`A${row}`).value = `Audit ${count} event ${i + 1}`;
      sheet.getCell(`B${row}`).value = "Description with umlauts: für den guten Zweck";
      sheet.getCell(`C${row}`).value = `https://example.invalid/image-${i}.jpg`;
      sheet.getCell(`D${row}`).value = "12,50";
      sheet.getCell(`G${row}`).value = 3;
    }
    const parsed = await parseAuctionImport(new Uint8Array(await workbook.xlsx.writeBuffer()));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    const result = await db.query<{ title: string; sort_order: number; status: string; starting_price: string; winner_count: number }>(`
      insert into public.auctions (title, description, image_url, starting_price, minimum_increment,
        maximum_bid_difference, winner_count, timer_duration_seconds, currency, status)
      select title, description, image_url, starting_price, minimum_increment,
        maximum_bid_difference, winner_count, timer_duration_seconds, currency, status::public.auction_status
      from jsonb_to_recordset($1::jsonb) as row(title text, description text, image_url text,
        starting_price numeric, minimum_increment numeric, maximum_bid_difference numeric,
        winner_count integer, timer_duration_seconds integer, currency text, status text)
      returning title, sort_order, status, starting_price, winner_count`, [JSON.stringify(parsed.auctions)]);
    expect(result.rows).toHaveLength(count);
    const expectedTitles = parsed.auctions.map(a => a.title);
    expect([...result.rows].sort((a, b) => a.sort_order - b.sort_order).map(a => a.title)).toEqual(expectedTitles);
    expect(result.rows.every(a => a.status === "upcoming" && Number(a.starting_price) === 12.5 && a.winner_count === 3)).toBe(true);
  });
});
