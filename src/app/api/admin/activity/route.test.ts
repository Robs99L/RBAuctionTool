import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ authorized: vi.fn(), rpc: vi.fn() }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: mocks.authorized }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdminClient: () => ({ rpc: mocks.rpc }) }));
import { POST } from "./route";

const auctionId = "00000000-0000-4000-8000-000000000001";
const result = { deletedParticipantCount: 12, deletedBidCount: 50, deletedWinnerCount: 5 };
function request(body: unknown = { scope: "all", confirmation: "DELETE" }, origin = "https://auction.example") {
  return new Request("https://auction.example/api/admin/activity", {
    method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SITE_ID", undefined);
  vi.clearAllMocks();
  mocks.authorized.mockResolvedValue(true);
  mocks.rpc.mockResolvedValue({ data: result, error: null });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("protected auction activity deletion API", () => {
  it("rejects cross-origin and unauthenticated deletion without accessing data", async () => {
    expect((await POST(request({ scope: "all", confirmation: "DELETE" }, "https://untrusted.example"))).status).toBe(403);
    mocks.authorized.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([null, {}, { scope: "all" }, { scope: "all", confirmation: "delete" },
    { scope: "all", confirmation: "DELETE " }, { scope: "all", confirmation: true }])("requires explicit confirmation: %j", async body => {
    expect((await POST(request(body))).status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([{ scope: "unknown" }, { scope: "event" }, { scope: "event", auctionId: null },
    { scope: "event", auctionId: "invalid" }, { scope: "event", auctionId: [auctionId] },
    { scope: "all", auctionId }, { scope: "all", auctionId: null }, {}])("rejects ambiguous deletion scopes: %j", async body => {
    expect((await POST(request({ ...body, confirmation: "DELETE" }))).status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("rejects invalid JSON without a database call", async () => {
    const malformed = new Request("https://auction.example/api/admin/activity", {
      method: "POST", headers: { origin: "https://auction.example" }, body: "{",
    });
    expect((await POST(malformed)).status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each(["all", "event"])("deletes %s activity in a single transaction and returns uncached counts", async scope => {
    const response = await POST(request({ scope, confirmation: "DELETE", ...(scope === "event" ? { auctionId } : {}) }));
    expect(response.status).toBe(200);
    expect(mocks.rpc.mock.calls).toEqual([["clear_auction_activity", {
      p_confirmation: "DELETE", p_auction_id: scope === "event" ? auctionId : null,
    }]]);
    expect(await response.json()).toEqual({ ok: true, ...result });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it.each([["PGRST202", 503], ["P0002", 404], ["23503", 500]])("handles database error %s without exposing internal details", async (code, status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rpc.mockResolvedValue({ data: null, error: { code, message: "Internal database details" } });
    const response = await POST(request());
    expect(response.status).toBe(status);
    expect(JSON.stringify(await response.json())).not.toContain("Internal database details");
  });
});
