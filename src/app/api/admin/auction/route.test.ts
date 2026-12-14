import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authorized: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
}));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: mocks.authorized }));
vi.mock("@/lib/supabase-admin", () => ({
  getSupabaseAdminClient: () => ({ rpc: mocks.rpc, from: mocks.from }),
  getSupabasePublicReadClient: vi.fn(),
}));
import { POST, PUT } from "./route";

const auctions = [{ id: "next", status: "upcoming", presentation_selected: true },
  { id: "previous", status: "ended", presentation_selected: false }];
function request(origin = "https://auction.example", action: "present" | "start_auction" | "reopen" = "present") {
  return new Request("https://auction.example/api/admin/auction", {
    method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify(action === "start_auction" ? { action } : { id: "next", action }),
  });
}
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SITE_ID", undefined);
  vi.clearAllMocks();
  mocks.authorized.mockResolvedValue(true);
  mocks.rpc.mockResolvedValue({ error: null });
  mocks.from.mockReturnValue({ select: () => ({ order: async () => ({ data: auctions, error: null }) }) });
});
afterEach(() => vi.unstubAllEnvs());

describe("administrator hosts editing", () => {
  function saveRequest(hosts: string, id = "") {
    const form = new FormData();
    Object.entries({ id, title: "Dinner", description: "For two", hosts,
      startingPrice: "0", minimumIncrement: "1", maximumDifference: "",
      winnerCount: "1", timerDurationMinutes: "2", currency: "EUR" })
      .forEach(([key, value]) => form.set(key, value));
    return new Request("https://auction.example/api/admin/auction", {
      method: "PUT", headers: { origin: "https://auction.example" }, body: form,
    });
  }

  it("stores the manually entered hosts separately from the description", async () => {
    const insert = vi.fn();
    const query = { insert, select: vi.fn(), single: vi.fn() };
    insert.mockReturnValue(query);
    query.select.mockReturnValue(query);
    query.single.mockResolvedValue({ data: { hosts: "Anna; Max" }, error: null });
    mocks.from.mockReturnValue(query);
    const response = await PUT(saveRequest(" Anna; Max "));
    expect(response.status).toBe(200);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ hosts: "Anna; Max", description: "For two" }));
  });

  it("rejects hosts over the length limit before writing to the database", async () => {
    const response = await PUT(saveRequest("x".repeat(501)));
    expect(response.status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("rejects hosts changes during live bidding", async () => {
    const query = { select: vi.fn(), eq: vi.fn(), single: vi.fn(), update: vi.fn() };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.single.mockResolvedValue({ data: { title: "Dinner", description: "For two", hosts: "Anna", status: "active", image_url: null }, error: null });
    mocks.from.mockReturnValue(query);
    const response = await PUT(saveRequest("Max", "event"));
    expect(response.status).toBe(409);
    expect(query.update).not.toHaveBeenCalled();
  });
});

describe("administrator presentation action", () => {
  it("starts the auction through the server's first-event selection without activating bidding", async () => {
    mocks.rpc.mockResolvedValue({ data: "next", error: null });
    const response = await POST(request("https://auction.example", "start_auction"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ auction: auctions[0], auctions });
    expect(mocks.rpc.mock.calls).toEqual([["start_auction_presentation"]]);
  });
  it("requires administrator authorization and the same origin to start the auction", async () => {
    expect((await POST(request("https://untrusted.example", "start_auction"))).status).toBe(403);
    mocks.authorized.mockResolvedValue(false);
    expect((await POST(request("https://auction.example", "start_auction"))).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("uses only the presentation RPC and returns the authoritative queue", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ auction: auctions[0], auctions });
    expect(mocks.rpc.mock.calls).toEqual([["set_presentation_auction", { p_auction_id: "next" }]]);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it("rejects a guest before making any database change", async () => {
    mocks.authorized.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("rejects a request from another origin before making any database change", async () => {
    expect((await POST(request("https://untrusted.example"))).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("reports a concurrent start that prevents presentation selection", async () => {
    mocks.rpc.mockResolvedValue({ error: { message: "End bidding before choosing another presentation event." } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await POST(request());
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "End bidding before choosing another presentation event." });
      expect(mocks.from).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});

describe("administrator event reopening", () => {
  it("uses only the server reopening transaction and returns the updated event", async () => {
    const reopened = { id: "next", status: "active", starts_at: "2026-12-14T18:00:15Z", ends_at: null };
    const query = { select: vi.fn(), eq: vi.fn(), single: vi.fn().mockResolvedValue({ data: reopened, error: null }) };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    mocks.from.mockReturnValue(query);
    const response = await POST(request("https://auction.example", "reopen"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ auction: reopened });
    expect(mocks.rpc.mock.calls).toEqual([["reopen_auction", { p_auction_id: "next" }]]);
  });
  it("requires an administrator session and a same-origin request", async () => {
    expect((await POST(request("https://untrusted.example", "reopen"))).status).toBe(403);
    mocks.authorized.mockResolvedValue(false);
    expect((await POST(request("https://auction.example", "reopen"))).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([
    ["Delete all bids and winner data before reopening this event.", "Delete all bids for this event before reopening it."],
    ["Only an ended auction event can be reopened.", "Only an ended event can be reopened."],
  ])("reports the reopening condition: %s", async (message, expected) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.rpc.mockResolvedValue({ error: { message } });
      const response = await POST(request("https://auction.example", "reopen"));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: expected });
      expect(mocks.from).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
  it("reports a missing migration without claiming that the event reopened", async () => {
    mocks.rpc.mockResolvedValue({ error: { code: "PGRST202" } });
    const response = await POST(request("https://auction.example", "reopen"));
    expect(response.status).toBe(503);
    expect((await response.json()).error).toContain("Apply the reopening migration");
    expect(mocks.from).not.toHaveBeenCalled();
  });
});
