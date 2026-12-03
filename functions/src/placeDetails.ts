// Looks up a place's Google review count, used to decide the quality tier.
// Uses a SERVER-side Google key (the on-device key is bundle-restricted and can't be used here).
// Requires the Places API (New) enabled on that key.

import * as logger from "firebase-functions/logger";
import { recordUsage, UsageContext } from "./usage";
import { tracedFetch } from "./tracing";

// userRatingCount is an Enterprise-tier field, so this bills as "Place Details Enterprise".
export async function fetchReviewCount(placeId: string, apiKey: string, usage?: UsageContext): Promise<number> {
  try {
    // Traced as "GET places.googleapis.com" (step "places"). The count itself is never put on the span.
    const res = await tracedFetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
      headers: {
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "userRatingCount",
      },
    }, "places");
    if (!res.ok) {
      logger.warn("review count lookup failed", { status: res.status });
      return 0;
    }
    await recordUsage(usage, {
      provider: "google", model: "places-details-enterprise", operation: "place_details", requests: 1,
    });
    const json = (await res.json()) as { userRatingCount?: number };
    return json.userRatingCount ?? 0;
  } catch (e) {
    logger.warn("review count lookup error", e as Error);
    return 0;
  }
}
