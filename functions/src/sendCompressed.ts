import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";

const COMPRESS_FROM_BYTES = 2_000;

/**
 * Sends JSON, compressed when the phone reads that. Guides shrink to less than half, and a list of
 * events to a tenth.
 */
export async function sendCompressed(req: Request, res: Response, body: object): Promise<void> {
  const json = Buffer.from(JSON.stringify(body));
  res.type("json").vary("Accept-Encoding");
  if (json.length < COMPRESS_FROM_BYTES || !/\bgzip\b/.test(req.get("Accept-Encoding") ?? "")) { res.send(json); return; }
  res.set("Content-Encoding", "gzip").send(await promisify(gzip)(json));
}
