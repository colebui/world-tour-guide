// Keeps one server of the app's function awake.
//
// Google shuts a server down after about 15 minutes without a call, and whoever opens the app next waits
// for a new one to start. A call every ten minutes should prevent nearly all of these waits. It costs at
// most $0.10 a month, what Google asks for one timer (the first three are free). It's no promise: Google may
// still replace a server at any moment. Setting MIN_INSTANCES in api.ts to 1 would prevent most of the rest,
// for about $10 a month.

import * as logger from "firebase-functions/logger";
import { projectID } from "firebase-functions/params";
import type { Request } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import type { Response } from "express";
import { getFirestore } from "firebase-admin/firestore";
import { forgetOldNetworks } from "./gate";
import { readDataCenters } from "./risk/dataCenters";
import { notesSaved } from "./risk/signs";

export const keepAwake = onSchedule(
  { schedule: "every 10 minutes", memory: "256MiB", maxInstances: 1, timeoutSeconds: 60, retryCount: 0 },
  async () => {
    const res = await fetch(`https://us-central1-${projectID.value()}.cloudfunctions.net/api/awake`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) logger.error("keepAwake: the app's function didn't answer as it should", { status: res.status });
  }
);

const READ_EVERY_MS = 60_000;
let readAt = 0;

/**
 * GET /awake, without signing in. It also reads from the database, so that the server's connection to it
 * stays in use too, and does what the risk score needs while nobody is waiting. Anyone can call this, so it
 * does both once a minute at most.
 */
export async function awake(_req: Request, res: Response): Promise<void> {
  forgetOldNetworks();
  if (Date.now() - readAt >= READ_EVERY_MS) {
    readAt = Date.now();
    await Promise.all([
      getFirestore().doc("places/warm-up").get().catch(() => undefined), // there is no such place
      readDataCenters(),
      notesSaved(),
    ]);
  }
  res.status(204).end();
}
