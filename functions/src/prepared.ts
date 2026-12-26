// Texts that were written ahead, thousands at a time and at half price (batch/README.md).
//
// They are kept in prepared_guides by the title of the Wikipedia article they are about, because that
// is all the batch knew: matching thousands of places to Google's IDs would cost money. When someone is
// the first to open a place, writeGuide finds its article anyway. If there is a text about that very
// article, it's used, and only the narration still has to be made. The guide is then saved like any other.
//
// adminApi (admin.ts) checks the key and hands this path over:
//   POST /guides/prepare   body { actor: { id, email? }, guides: [{ title, reply, pages, model, promptVersion }] }
//                          -> { saved }     up to 100 at once; a text for the same article is replaced
//   POST /guides/batches   body { actor, batch }   -> { ok }    what a batch made and cost; the same id again replaces it
//   GET  /guides/batches   -> { batches, nextCursor: null }    for the admin console, oldest first

import * as logger from "firebase-functions/logger";
import type { Request } from "firebase-functions/v2/https";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { SpanKind } from "@opentelemetry/api";
import { recordAudit } from "./audit";
import { HttpError } from "./auth";
import { finishGuide, readSections, type Section } from "./guideText";
import { inSpan, markError } from "./tracing";
import type { Article } from "./wikipedia";

const MAX_AT_ONCE = 100;
const MAX_REPLY = 30_000;

/** A text as it's kept: the model's reply, and the pages of the web that its [pop] section refers to by number. */
export interface PreparedText {
  title: string;
  reply: string;
  pages: string[];
  model: string;
  promptVersion: string;
}

/**
 * What a batch made and cost. The scripts ask Claude themselves, so nothing of it is in usage_events:
 * this is the only place that knows.
 */
export interface GuideBatch {
  /** The folder it was made in, such as "world-guide-batch". */
  id: string;
  /** When its first and its last guide was written. */
  startedAt: Timestamp;
  endedAt: Timestamp;
  /** The texts that were handed in, those that were left out, and replies that were paid for and can't be used. */
  guides: number;
  leftOut: number;
  failed: number;
  costUsd: number;
  model: string;
  promptVersion: string;
  cities: { city: string; guides: number }[];
}

const batches = () => getFirestore().collection("guide_batches");
const refFor = (title: string) => getFirestore().collection("prepared_guides").doc(encodeURIComponent(title.replace(/ /g, "_")));

/** The text about this article, or null. An article that isn't about one spot, such as a chain's, has none. Never throws. */
export async function findPrepared(article: Article | null): Promise<{ sections: Section[]; pages: string[]; model: string; promptVersion: string } | null> {
  if (!article?.isLocal) return null;
  return inSpan("firestore.get prepared_guides", "cache", async (span) => {
    try {
      const text = (await refFor(article.title).get()).data() as PreparedText | undefined;
      if (!text) return null;
      const sections = readSections(text.reply, true);
      finishGuide(sections); // throws when something is missing, and then a new one is written
      return { sections, pages: text.pages, model: text.model, promptVersion: text.promptVersion };
    } catch (err) {
      logger.warn("a prepared guide can't be used", { err: String(err) });
      markError(span, err);
      return null;
    }
  }, { kind: SpanKind.CLIENT, attributes: { "db.system.name": "firestore", "db.collection.name": "prepared_guides" } });
}

const bad = (why: string) => new HttpError(400, "bad_request", why);
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** Checks what came in, down to whether each text really is a guide. Pure; tested. */
export function parsePrepared(body: any): PreparedText[] {
  const rows = body?.guides;
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_AT_ONCE) throw bad(`body.guides must be a list of 1 to ${MAX_AT_ONCE}`);
  return rows.map((row, i) => {
    const { title, reply, pages, model, promptVersion } = row ?? {};
    if (!isText(title, 300) || !isText(reply, MAX_REPLY) || !isText(model, 100) || !isText(promptVersion, 20)) throw bad(`guides[${i}] lacks something`);
    if (!Array.isArray(pages) || pages.length > 20 || !pages.every((page) => isText(page, 2_000) && /^https?:\/\//.test(page))) throw bad(`guides[${i}].pages must be web addresses`);
    try {
      finishGuide(readSections(reply, true));
    } catch (err) {
      throw bad(`guides[${i}] isn't a whole guide: ${(err as Error).message}`);
    }
    return { title, reply, pages, model, promptVersion };
  });
}

/** Checks what a batch says about itself. Pure; tested. */
export function parseBatch(body: any): GuideBatch {
  const { id, startedAt, endedAt, guides, leftOut, failed, costUsd, model, promptVersion, cities } = body?.batch ?? {};
  if (!isText(id, 60) || !/^[A-Za-z0-9][\w.-]*$/.test(id)) throw bad("batch.id must be a short name, without spaces");
  const [first, last] = [startedAt, endedAt].map((time) => (isText(time, 40) ? Date.parse(time) : NaN));
  if (!(first <= last)) throw bad("batch.startedAt and batch.endedAt must be times, the earlier one first");
  const isCount = (n: unknown): n is number => Number.isInteger(n) && Number(n) >= 0;
  if (![guides, leftOut, failed].every(isCount)) throw bad("batch.guides, leftOut and failed must be whole numbers");
  if (typeof costUsd !== "number" || !(costUsd >= 0 && costUsd < Infinity)) throw bad("batch.costUsd must be an amount");
  if (!isText(model, 100) || !isText(promptVersion, 20)) throw bad("batch.model and batch.promptVersion are required");
  if (!Array.isArray(cities) || cities.length > 1_000 || !cities.every((c) => isText(c?.city, 200) && isCount(c.guides))) throw bad("batch.cities must be a list of { city, guides }");
  return {
    id, startedAt: Timestamp.fromMillis(first), endedAt: Timestamp.fromMillis(last), guides, leftOut, failed, costUsd, model, promptVersion,
    cities: cities.map((c) => ({ city: c.city, guides: c.guides })),
  };
}

/** Who sent it, for the audit log. */
function adminOf(req: Request): { type: "admin"; id: string; email: string | null } {
  const actor = req.body?.actor;
  if (typeof actor?.id !== "string" || !actor.id) throw new HttpError(400, "actor_required", "body.actor.id is required");
  return { type: "admin", id: actor.id, email: typeof actor.email === "string" ? actor.email : null };
}

export async function saveBatch(req: Request): Promise<{ ok: true }> {
  const actor = adminOf(req);
  const batch = parseBatch(req.body);
  await batches().doc(batch.id).set(batch);
  await recordAudit({ action: "guide.batch", actor, source: "admin_api", details: { batch: batch.id, count: batch.guides, costUsd: batch.costUsd } });
  return { ok: true };
}

export const listBatches = async () => (await batches().orderBy("startedAt").get()).docs.map((doc) => doc.data());

export async function savePrepared(req: Request): Promise<{ saved: number }> {
  const actor = adminOf(req);
  const texts = parsePrepared(req.body);
  const batch = getFirestore().batch();
  for (const text of texts) batch.set(refFor(text.title), { ...text, savedAt: FieldValue.serverTimestamp() });
  await batch.commit();
  await recordAudit({ action: "guide.prepare", actor, source: "admin_api", details: { count: texts.length } });
  return { saved: texts.length };
}
