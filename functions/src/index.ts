// World Guide backend: the Cloud Functions that get deployed. The code lives in the other files.
//
//   api               everything the app calls (see the route list in api.ts)
//   lookAround        finds what's hot and what's on in an area someone opened, in the background
//   adminApi          read API for the admin console
//   revenuecatWebhook subscription events
//   keepAwake         calls api every ten minutes, so that a server is ready when someone opens the app
//
// The four functions at the bottom are endpoints of the app under their old separate names. Apps that
// are out there call them, so they have to stay until no such version is in use.

import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { APP_OPTIONS, ROUTES } from "./api";

initializeApp();

// On a new server the first database call takes 0.6 to 1 second, because it has to connect first.
// This one connects while the server is still starting. (K_SERVICE is only set on a live server.)
if (process.env.K_SERVICE) getFirestore().doc("places/warm-up").get().catch(() => undefined);

export { api } from "./api";
export { lookAround } from "./trending/lookAround";
export { adminApi } from "./admin";
export { revenuecatWebhook } from "./revenuecat";
export { keepAwake } from "./keepAwake";

export const getPlaceContent = onRequest(APP_OPTIONS, ROUTES["/getPlaceContent"]);
export const streamPlaceContent = onRequest(APP_OPTIONS, ROUTES["/streamPlaceContent"]);
export const itineraryChat = onRequest(APP_OPTIONS, ROUTES["/itineraryChat"]);
export const deleteUserData = onRequest(APP_OPTIONS, ROUTES["/deleteUserData"]);
