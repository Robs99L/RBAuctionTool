import { crossOriginResponse, isSameOriginRequest, noStoreJson } from "@/lib/admin-api";
import { isAdminRequest } from "@/lib/admin-auth";
import type { ClearAuctionActivityResult } from "@/lib/auction-activity";
import { getSupabaseAdminClient } from "@/lib/supabase-admin";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return crossOriginResponse();
  if (!(await isAdminRequest())) {
    return noStoreJson({ error: "Administrator authorization required." }, { status: 401 });
  }
  const body = await request.json().catch(() => null);
  if (!body || body.confirmation !== "DELETE") {
    return noStoreJson({ error: "Type DELETE to confirm deleting auction activity." }, { status: 400 });
  }
  if ((body.scope !== "all" && body.scope !== "event")
    || (body.scope === "all" && "auctionId" in body)
    || (body.scope === "event" && (typeof body.auctionId !== "string" || !uuidPattern.test(body.auctionId)))) {
    return noStoreJson({ error: "Choose all activity or a valid event to delete bids." }, { status: 400 });
  }

  try {
    const { data, error } = await getSupabaseAdminClient().rpc("clear_auction_activity", {
      p_confirmation: body.confirmation,
      p_auction_id: body.scope === "event" ? body.auctionId : null,
    });
    if (error) throw error;
    return noStoreJson({ ok: true, ...data as ClearAuctionActivityResult });
  } catch (error) {
    console.error("Could not delete auction activity.", error);
    const code = typeof error === "object" && error && "code" in error ? error.code : null;
    return noStoreJson({ error: code === "PGRST202"
      ? "Activity deletion is not available yet. Apply the activity migration first."
      : code === "P0002" ? "This event no longer exists. Refresh the event queue."
        : "Could not delete auction activity. Refresh and check the results before trying again." },
    { status: code === "PGRST202" ? 503 : code === "P0002" ? 404 : 500 });
  }
}
