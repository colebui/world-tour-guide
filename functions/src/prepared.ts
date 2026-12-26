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

import * as logger from "firebase-functions/logger";
import type { Request } from "firebase-functions/v2/https";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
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

/** Checks what came in, down to whether each text really is a guide. Pure; tested. */
export function parsePrepared(body: any): PreparedText[] {
  const bad = (why: string) => new HttpError(400, "bad_request", why);
  const rows = body?.guides;
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_AT_ONCE) throw bad(`body.guides must be a list of 1 to ${MAX_AT_ONCE}`);
  const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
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

export async function savePrepared(req: Request): Promise<{ saved: number }> {
  const actor = req.body?.actor;
  if (typeof actor?.id !== "string" || !actor.id) throw new HttpError(400, "actor_required", "body.actor.id is required");
  const texts = parsePrepared(req.body);
  const batch = getFirestore().batch();
  for (const text of texts) batch.set(refFor(text.title), { ...text, savedAt: FieldValue.serverTimestamp() });
  await batch.commit();
  await recordAudit({
    action: "guide.prepare",
    actor: { type: "admin", id: actor.id, email: typeof actor.email === "string" ? actor.email : null },
    source: "admin_api",
    details: { count: texts.length },
  });
  return { saved: texts.length };
}
