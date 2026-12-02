import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ authorized: vi.fn(), rpc: vi.fn(), from: vi.fn(), remove: vi.fn(), storage: vi.fn() }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: mocks.authorized }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdminClient: () => ({ rpc: mocks.rpc, from: mocks.from, storage: { from: mocks.storage } }) }));
import { POST } from "./route";

const ownImage = "https://test.supabase.co/storage/v1/object/public/product-images/event/image.webp";
const result = { deletedEventCount: 30, deletedParticipantCount: 12, deletedBidCount: 50, deletedWinnerCount: 5, imageUrls: [] as string[] };
function request(body: unknown = { confirmation: "RESET" }, origin = "https://auction.example") {
  return new Request("https://auction.example/api/admin/reset", {
    method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SITE_ID", undefined);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
  vi.clearAllMocks();
  mocks.authorized.mockResolvedValue(true);
  mocks.rpc.mockResolvedValue({ data: result, error: null });
  mocks.from.mockReturnValue({ select: () => ({ eq: async () => ({ count: 0, error: null }) }) });
  mocks.storage.mockReturnValue({ remove: mocks.remove });
  mocks.remove.mockResolvedValue({ error: null });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("protected database reset API", () => {
  it("rejects unauthenticated and cross-origin requests without accessing the database", async () => {
    expect((await POST(request({ confirmation: "RESET" }, "https://untrusted.example"))).status).toBe(403);
    mocks.authorized.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([null, {}, { confirmation: "reset" }, { confirmation: true }, { confirmation: "RESET " }])("requires explicit confirmation: %j", async body => {
    expect((await POST(request(body))).status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("uses a single reset transaction and returns counts without exposing image URLs", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(mocks.rpc.mock.calls).toEqual([["reset_auction_data", { p_confirmation: "RESET" }]]);
    const payload = await response.json();
    expect(payload).toEqual({ ok: true, deletedEventCount: 30, deletedParticipantCount: 12,
      deletedBidCount: 50, deletedWinnerCount: 5, imageCleanupFailed: false });
    expect(payload).not.toHaveProperty("imageUrls");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it("cleans up only unused images belonging to this project's bucket", async () => {
    mocks.rpc.mockResolvedValue({ data: { ...result, imageUrls: [ownImage,
      "https://external.example/storage/v1/object/public/product-images/event/external.webp", "https://external.example/photo.png"] }, error: null });
    expect((await POST(request())).status).toBe(200);
    expect(mocks.remove.mock.calls).toEqual([[["event/image.webp"]]]);
    expect(mocks.storage).toHaveBeenCalledWith("product-images");
    expect(mocks.from).toHaveBeenCalledTimes(1);
  });
  it("retains images reused by events created after the reset", async () => {
    mocks.rpc.mockResolvedValue({ data: { ...result, imageUrls: [ownImage] }, error: null });
    mocks.from.mockReturnValue({ select: () => ({ eq: async () => ({ count: 1, error: null }) }) });
    expect((await POST(request())).status).toBe(200);
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it.each(["lookup", "storage"])("reports %s cleanup failures separately from a successful database reset", async failure => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rpc.mockResolvedValue({ data: { ...result, imageUrls: [ownImage] }, error: null });
    if (failure === "lookup") mocks.from.mockReturnValue({ select: () => ({ eq: async () => ({ count: null, error: { message: "Lookup unavailable" } }) }) });
    else mocks.remove.mockResolvedValue({ error: { message: "Storage unavailable" } });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, deletedEventCount: 30, imageCleanupFailed: true });
  });
  it.each(["PGRST202", "23503"])("reports database failure %s without deleting any Storage objects", async code => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rpc.mockResolvedValue({ data: null, error: { code, message: "Internal database details" } });
    const response = await POST(request());
    expect(response.status).toBe(code === "PGRST202" ? 503 : 500);
    expect(JSON.stringify(await response.json())).not.toContain("Internal database details");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});
