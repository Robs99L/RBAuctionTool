import { crossOriginResponse, isSameOriginRequest, noStoreJson } from "@/lib/admin-api";
import { isAdminRequest } from "@/lib/admin-auth";
import { PRODUCT_IMAGE_BUCKET, productImagePathFromUrl } from "@/lib/product-image";
import { getSupabaseAdminClient } from "@/lib/supabase-admin";

type ResetResult = {
  deletedEventCount: number;
  deletedParticipantCount: number;
  deletedBidCount: number;
  deletedWinnerCount: number;
  imageUrls: string[];
};

async function removeUnusedResetImage(client: ReturnType<typeof getSupabaseAdminClient>, imageUrl: string) {
  const path = productImagePathFromUrl(imageUrl);
  // Imported images on other hosts must never cause local Storage deletions.
  if (!path || new URL(imageUrl).origin !== new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin) return;
  const { count, error } = await client.from("auctions")
    .select("id", { count: "exact", head: true }).eq("image_url", imageUrl);
  if (error) throw error;
  if (count !== 0) return;
  const { error: removalError } = await client.storage.from(PRODUCT_IMAGE_BUCKET).remove([path]);
  if (removalError) throw removalError;
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return crossOriginResponse();
  if (!(await isAdminRequest())) {
    return noStoreJson({ error: "Administrator authorization required." }, { status: 401 });
  }
  const body = await request.json().catch(() => null);
  if (body?.confirmation !== "RESET") {
    return noStoreJson({ error: "Type RESET to confirm deleting all auction data." }, { status: 400 });
  }

  try {
    const client = getSupabaseAdminClient();
    const { data, error } = await client.rpc("reset_auction_data", { p_confirmation: body.confirmation });
    if (error) throw error;
    const { imageUrls, ...counts } = data as ResetResult;
    let imageCleanupFailed = false;
    // Storage is cleaned after the database commits; a Storage outage must
    // never misreport a successful reset as a failed database transaction.
    for (let index = 0; index < imageUrls.length; index += 6) {
      const results = await Promise.allSettled(imageUrls.slice(index, index + 6)
        .map(url => removeUnusedResetImage(client, url)));
      for (const result of results) {
        if (result.status === "rejected") {
          imageCleanupFailed = true;
          console.error("Could not clean up an event image after resetting auction data.", result.reason);
        }
      }
    }
    return noStoreJson({ ok: true, ...counts, imageCleanupFailed });
  } catch (error) {
    console.error("Could not reset auction data.", error);
    const migrationMissing = typeof error === "object" && error && "code" in error && error.code === "PGRST202";
    return noStoreJson({ error: migrationMissing
      ? "Database reset is not available yet. Apply the reset migration first."
      : "Could not reset the auction database. Refresh and check the event queue before trying again." }, { status: migrationMissing ? 503 : 500 });
  }
}
