// World Guide backend: the Cloud Functions that get deployed. The code lives in the other files.
//
//   api               everything the app calls (see the route list in api.ts)
//   lookAround        finds what's hot and what's on in an area someone opened, in the background
//   adminApi          read API for the admin console
//   revenuecatWebhook subscription events
//
// The four functions at the bottom are the app's endpoints under their old separate names. Builds
// of the app from before December 2026 still call them; remove them once no such build is in use.

import { initializeApp } from "firebase-admin/app";
import { onRequest } from "firebase-functions/v2/https";
import { APP_OPTIONS, ROUTES } from "./api";

initializeApp();

export { api } from "./api";
export { lookAround } from "./trending/lookAround";
export { adminApi } from "./admin";
export { revenuecatWebhook } from "./revenuecat";

export const getPlaceContent = onRequest(APP_OPTIONS, ROUTES["/getPlaceContent"]);
export const streamPlaceContent = onRequest(APP_OPTIONS, ROUTES["/streamPlaceContent"]);
export const itineraryChat = onRequest(APP_OPTIONS, ROUTES["/itineraryChat"]);
export const deleteUserData = onRequest(APP_OPTIONS, ROUTES["/deleteUserData"]);
