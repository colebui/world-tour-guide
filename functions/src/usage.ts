// Per-user usage + cost logging, and the admin audit log.
//
// Every paid provider call the backend makes writes one doc to `usage_events/{id}`, so the admin
// console can show what each user costs. Admin-relevant actions (account deletes, trial resets,
// subscription changes) write to `audit_log/{id}`. Both collections are server-only (Firestore
// rules deny clients) and are read by the console through the `adminApi` function (admin.ts).
//
// Logging is best-effort: a failed write is logged and swallowed, never surfaced to the user.
// Full field reference: docs/usage-and-audit.md

import { randomUUID } from "crypto";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { estimateCostUsd, isPriced, PRICE_VERSION, UsageAmounts } from "./pricing";

export const USAGE_COLLECTION = "usage_events";
export const AUDIT_COLLECTION = "audit_log";

export type Provider = "anthropic" | "openai" | "elevenlabs" | "google";
export type Operation = "place_content" | "tts" | "place_details" | "itinerary_chat" | "event_discovery" | "trend_discovery" | "place_match";

/** Who and what a group of provider calls is for. One per guide generation. */
export interface UsageContext {
  uid: string;
  requestId: string;
  placeId?: string;
  tier?: "standard" | "premium";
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

export type AuditAction = "account.delete" | "trial.reset" | "subscription.update" | "event.hide" | "event.unhide";

export interface AuditActor {
  type: "user" | "admin" | "system";
  id: string;
  email?: string | null;
}

export interface AuditEvent {
  id: string;
  occurredAt: Timestamp;
  action: AuditAction;
  actor: AuditActor;
  /** The user it was done to. Absent when the action isn't about a user. */
  targetUid?: string;
  source: "app" | "admin_api" | "revenuecat";
  details: Record<string, unknown>;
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

/**
 * Records one paid provider call. Resolves when it's saved and never rejects. Where someone is
 * waiting for the rest, don't await it: await usageSaved() once at the end of the request instead,
 * because the server may be frozen right after.
 */
export function recordUsage(
  ctx: UsageContext | undefined,
  call: { provider: Provider; model: string; operation: Operation } & UsageAmounts
): Promise<void> {
  if (!ctx) return Promise.resolve();
  const save = async () => {
    try {
      const event = buildUsageEvent(ctx, call);
      await getFirestore().collection(USAGE_COLLECTION).doc(event.id).set(event);
    } catch (err) {
      logger.error("recordUsage failed", { err: String(err), model: call.model, uid: ctx.uid });
    }
  };
  const saving = save();
  (ctx.writes ??= []).push(saving);
  return saving;
}

/** Resolves once every row recorded so far is saved. Never rejects. */
export async function usageSaved(ctx: UsageContext): Promise<void> {
  await Promise.all(ctx.writes ?? []);
}

export const DELETED_UID = "deleted";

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

/** Records one admin-relevant action. Never throws. */
export async function recordAudit(
  entry: Omit<AuditEvent, "id" | "occurredAt" | "details"> & { details?: Record<string, unknown> }
): Promise<void> {
  try {
    const event: AuditEvent = {
      id: randomUUID(),
      occurredAt: Timestamp.now(),
      details: {},
      ...entry,
    };
    await getFirestore().collection(AUDIT_COLLECTION).doc(event.id).set(event);
  } catch (err) {
    logger.error("recordAudit failed", { err: String(err), action: entry.action });
  }
}
