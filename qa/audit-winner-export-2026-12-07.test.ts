import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestAuctionDatabase } from "../src/lib/test-auction-database";

const state = vi.hoisted(() => ({ authenticated: true, report: [] as Record<string, unknown>[] }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: async () => state.authenticated }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdminClient: () => ({
  rpc: async (name: string) => {
    expect(name).toBe("get_auction_winner_report");
    return { data: state.report, error: null };
  },
}) }));
import { GET } from "../src/app/api/admin/export/route";

describe("finalized winner CSV audit", () => {
  let db: PGlite;
  beforeAll(async () => { db = await createTestAuctionDatabase(); }, 30000);
  afterAll(async () => { await db?.close(); });

  it("exports the actual finalized PostgreSQL winners with contacts, amounts and safe CSV cells", async () => {
    const eventId = randomUUID();
    await db.query(`insert into public.auctions (id, title, starting_price, winner_count, status, starts_at)
      values ($1, '=Charity event', 50, 2, 'active', now() - interval '1 minute')`, [eventId]);
    const entrants = [
      { name: "Anna Müller", email: "anna@example.invalid", amount: 100 },
      { name: "=SUM(1,1)", email: "test@example.invalid", amount: 250 },
      { name: 'John "Charity"', email: "john@example.invalid", amount: 200 },
    ];
    for (const entrant of entrants) {
      const userId = randomUUID();
      await db.query("insert into auth.users (id) values ($1)", [userId]);
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
      await db.query("select * from public.join_auction_with_contact($1, $2, $3)", [eventId, entrant.name, entrant.email]);
      await db.query("select * from public.place_bid($1, $2)", [eventId, entrant.amount]);
    }
    expect((await db.query("select * from public.get_auction_winner_report()")).rows).toHaveLength(0);
    await db.query("select public.end_auction($1)", [eventId]);
    state.report = (await db.query<Record<string, unknown>>("select * from public.get_auction_winner_report()")).rows;
    expect(state.report.map(row => Number(row.winning_amount))).toEqual([250, 200]);
    expect(state.report.map(row => row.email)).toEqual(["test@example.invalid", "john@example.invalid"]);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = new TextDecoder().decode(bytes);
    expect(csv.split("\r\n")).toHaveLength(3);
    expect(csv).toContain('"\'=SUM(1,1)"');
    expect(csv).toContain('"John ""Charity"""');
    expect(csv).toContain('"\'=Charity event"');
    expect(csv).not.toContain("anna@example.invalid");
  });

  it("denies CSV access without an admin session", async () => {
    state.authenticated = false;
    const response = await GET();
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });
});
