// One Cloud Function for everything the app calls:  POST {function URL}/{route}
//
// Why one function and not one per endpoint: each Cloud Function runs on its own instances, so five
// functions means five separate cold starts for the same person, and five instances to pay for if
// they are to stay warm. Here a single warm instance serves every screen, and its Firestore
// connection, sign-in certificates and small in-memory caches are shared by all routes.
//
// To add a route: write a plain Handler `(req, res, root)` in its own file and add one line below.
// `traced` gives it a trace named after the route. Use authenticate() and admit() from gate.ts.

import { onRequest, type HttpsOptions, type Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { deleteUserData } from "./account";
import { itineraryChat } from "./chat";
import { getPlaceContent, streamPlaceContent } from "./guide";
import { awake } from "./keepAwake";
import { journey } from "./journeys";
import { knownPlaces } from "./knownPlaces";
import { nearbyGuides } from "./nearbyGuides";
import { appStoreAccount } from "./people";
import { mapPins, popularPlaces, searchPlaces, transitRoute } from "./places";
import { APP_SECRETS } from "./secrets";
import { timings } from "./timings";
import { tokens } from "./tokenRoutes";
import { traced } from "./tracing";
import { nearbyNow } from "./trending/nearby";
import { placeEvents } from "./trending/placeEvents";
import { walkHighlights, walkNearby, walkReport } from "./walk";

type Endpoint = (req: Request, res: Response) => Promise<void>;

export const ROUTES: Record<string, Endpoint> = {
  "/streamPlaceContent": traced("streamPlaceContent", streamPlaceContent),
  "/getPlaceContent": traced("getPlaceContent", getPlaceContent),
  "/nearbyGuides": traced("nearbyGuides", nearbyGuides),
  "/itineraryChat": traced("itineraryChat", itineraryChat),
  "/deleteUserData": deleteUserData,
  "/appStoreAccount": appStoreAccount,
  "/knownPlaces": traced("knownPlaces", knownPlaces),
  "/mapPins": traced("mapPins", mapPins),
  "/popularPlaces": traced("popularPlaces", popularPlaces),
  "/searchPlaces": traced("searchPlaces", searchPlaces),
  "/transitRoute": traced("transitRoute", transitRoute),
  "/nearbyNow": traced("nearbyNow", nearbyNow),
  "/placeEvents": traced("placeEvents", placeEvents),
  "/walkNearby": traced("walkNearby", walkNearby),
  "/walkHighlights": traced("walkHighlights", walkHighlights),
  "/walkReport": traced("walkReport", walkReport),
  "/tokens": traced("tokens", tokens),
  "/timings": timings,
  "/journey": journey,
  "/awake": awake,
};

/** Instances kept running while nobody uses the app. 1 removes most of the cold starts that keepAwake.ts can't, but bills all month. */
const MIN_INSTANCES = 0;
/** The most instances a flood can start: 10 of them answer 800 requests at once. */
const MAX_INSTANCES = 10;

export const APP_OPTIONS: HttpsOptions = {
  secrets: APP_SECRETS,
  cors: false, // only the app calls this; no website needs to
  maxInstances: MAX_INSTANCES,
  timeoutSeconds: 180, // looking a venue up on the web takes longest
  memory: "512MiB",
  cpu: 1,
  concurrency: 80,
};

export const api = onRequest({ ...APP_OPTIONS, minInstances: MIN_INSTANCES }, async (req, res) => {
  const endpoint = ROUTES[req.path.replace(/\/$/, "")];
  if (!endpoint) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await endpoint(req, res);
});
