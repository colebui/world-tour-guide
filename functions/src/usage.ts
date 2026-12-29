// Per-user usage and cost logging.
//
// Every paid provider call the backend makes writes one doc to `usage_events/{id}`, so the admin
// console can show what each user costs, and adds its cost to the spending totals (budget.ts). The
// collection is server-only (Firestore rules deny clients) and the console reads it through the
// `adminApi` function (admin.ts).
//
// Logging is best-effort: a failed write is logged and swallowed, never surfaced to the user.
// Full field reference: docs/usage-and-audit.md

import { randomUUID } from "crypto";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { addSpend, paidShare, saveRest, type SetAside } from "./budget";
import { estimateCostUsd, isPriced, PRICE_VERSION, UsageAmounts } from "./pricing";
import type { Tab } from "./tokens";

export const USAGE_COLLECTION = "usage_events";

export type Provider = "anthropic" | "openai" | "elevenlabs" | "google";
export type Operation =
  | "place_content" | "tts" | "place_details" | "itinerary_chat"
  | "map_pins" | "popular_places" | "place_search" | "transit_route" | "walk_nearby" | "known_places"
  | "event_discovery" | "trend_discovery" | "place_match";

/** Who and what a group of provider calls is for. One per guide generation. */
export interface UsageContext {
  uid: string;
  requestId: string;
  placeId?: string;
  tier?: "standard" | "premium";
  /** Counted as spent before the work began (gate.ts). What the calls really cost comes out of it. */
  setAside?: SetAside;
  /** What the work comes to for the person who asked for it. The backend's own work has none. */
  tab?: Tab;
  /** What a guide's narration came to: characters spoken, and the credits ElevenLabs says it charged. */
  narrated?: { characters: number; credits: number };
  /** Rows still being saved. See usageSaved. */
  writes?: Promise<void>[];
}

export interface UsageEvent {
  id: string;
  uid: string;
  occurredAt: Timestamp;
  provider: Provider;
  model: string;
  operation: Operation;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  characters: number;
  requests: number;
  costUsd: number;
  priceVersion: string;
  requestId: string;
  placeId: string | null;
  tier: "standard" | "premium" | null;
}

export function newUsageContext(uid: string, placeId?: string): UsageContext {
  return { uid, requestId: randomUUID(), placeId };
}

/** Builds the usage doc (pure; exported for tests). */
export function buildUsageEvent(
  ctx: UsageContext,
  call: { provider: Provider; model: string; operation: Operation } & UsageAmounts,
  now: Timestamp = Timestamp.now()
): UsageEvent {
  if (!isPriced(call.model)) logger.warn("no price for model; costUsd=0", { model: call.model });
  const requests = call.requests ?? 1;
  return {
    id: randomUUID(),
    uid: ctx.uid,
    occurredAt: now,
    provider: call.provider,
    model: call.model,
    operation: call.operation,
    inputTokens: call.inputTokens ?? 0,
    cachedInputTokens: call.cachedInputTokens ?? 0,
    outputTokens: call.outputTokens ?? 0,
    characters: call.characters ?? 0,
    requests,
    costUsd: estimateCostUsd(call.model, { ...call, requests }),
    priceVersion: PRICE_VERSION,
    requestId: ctx.requestId,
    placeId: ctx.placeId ?? null,
    tier: ctx.tier ?? null,
  };
}

/** Writes of every request that aren't saved yet. */
const underWay = new Set<Promise<void>>();

/** Lets usageSaved() wait for a write that nobody else waits for. It must not reject. */
export function track(write: Promise<void>): Promise<void> {
  underWay.add(write);
  void write.then(() => underWay.delete(write));
  return write;
}

/**
 * Records one paid provider call and counts it toward the spending ceilings. Resolves when that's
 * saved and never rejects. Where someone is waiting for the rest, don't await it. A stream awaits
 * usageSaved() once at its end instead, because the server may be frozen right after. A JSON reply
 * needn't: by the time it goes out the row is on its way (see HANDOVER_MS in tracing.ts).
 */
export function recordUsage(
  ctx: UsageContext | undefined,
  call: { provider: Provider; model: string; operation: Operation } & UsageAmounts
): Promise<void> {
  if (!ctx) return Promise.resolve();
  const save = async () => {
    try {
      const event = buildUsageEvent(ctx, call);
      const purse = call.provider === "google" ? "google" : "ai";
      const setAside = ctx.setAside?.purse === purse ? ctx.setAside : undefined;
      ctx.tab?.spent(event.costUsd * (setAside?.paid ?? (purse === "google" ? paidShare(event) : 1)));
      const rest = setAside ? setAside.cover(event.costUsd) : event.costUsd;
      await Promise.all([
        getFirestore().collection(USAGE_COLLECTION).doc(event.id).set(event),
        rest > 0 && addSpend(purse, rest, purse === "google" ? event : undefined),
      ]);
    } catch (err) {
      logger.error("recordUsage failed", { err: String(err), model: call.model, uid: ctx.uid });
    }
  };
  const saving = track(save());
  (ctx.writes ??= []).push(saving);
  return saving;
}

/**
 * Resolves once every row recorded so far is saved: this request's, or everyone's. Call it for a
 * request when its work is over, because that also gives back the money it didn't need, writes down what
 * it came to for the person, and saves the spending totals. Never rejects.
 */
export async function usageSaved(ctx?: UsageContext): Promise<void> {
  const released = ctx?.setAside?.release();
  const closed = ctx?.tab?.close();
  await Promise.all([...(ctx ? ctx.writes ?? [] : underWay), released, closed, saveRest()]);
}

export const DELETED_UID = "deleted";
/** Work that isn't done for one person, such as background lookups and guides written ahead. */
export const SYSTEM_UID = "system";

/**
 * On account deletion, unlinks the user's usage rows instead of deleting them: `uid` becomes
 * "deleted" so cost totals stay correct but nothing ties them to a person. Returns rows changed.
 */
export async function anonymizeUsage(uid: string): Promise<number> {
  const db = getFirestore();
  let changed = 0;
  for (;;) {
    const snap = await db.collection(USAGE_COLLECTION).where("uid", "==", uid).limit(400).get();
    if (snap.empty) return changed;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.update(d.ref, { uid: DELETED_UID, anonymizedAt: Timestamp.now() }));
    await batch.commit();
    changed += snap.size;
  }
}
