// The audit log: account deletions, trial resets, subscription changes, hidden events, guides written
// ahead and spending warnings, one document each in audit_log/{id}. The admin console reads them through adminApi (admin.ts).
// Full field reference: docs/usage-and-audit.md

import { randomUUID } from "crypto";
import * as logger from "firebase-functions/logger";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

export const AUDIT_COLLECTION = "audit_log";

export type AuditAction =
  | "account.delete" | "trial.reset" | "subscription.update" | "event.hide" | "event.unhide" | "guide.write" | "guide.prepare" | "guide.batch"
  | "budget.warning" | "budget.reached";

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
  /** The person it was done to. Absent when it isn't about a person. */
  targetUid?: string;
  source: "app" | "admin_api" | "revenuecat" | "backend";
  details: Record<string, unknown>;
}

const ALREADY_EXISTS = 6; // gRPC status code

/**
 * Records one action. Never throws. Pass `onceAs` for something that several instances may notice
 * at the same time: only the first one with that id is kept.
 */
export async function recordAudit(
  entry: Omit<AuditEvent, "id" | "occurredAt" | "details"> & { details?: Record<string, unknown> },
  onceAs?: string
): Promise<void> {
  const event: AuditEvent = { id: onceAs ?? randomUUID(), occurredAt: Timestamp.now(), details: {}, ...entry };
  try {
    await getFirestore().collection(AUDIT_COLLECTION).doc(event.id).create(event);
  } catch (err) {
    if (onceAs && (err as { code?: unknown }).code === ALREADY_EXISTS) return;
    logger.error("recordAudit failed", { err: String(err), action: entry.action });
  }
}
