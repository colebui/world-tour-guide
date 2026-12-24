// The area being looked around, and how it is described to Claude.

import tzlookup from "@photostructure/tz-lookup";
import { cellCenter, type LatLng } from "./cells";
import { localDateOf } from "./recurrence";
import type { Surroundings } from "./wikipediaViews";

/** How far around the middle of a cell to look. Reaches a little past its corners. */
export const LOOK_RADIUS_M = 8_000;

export interface Where {
  cell: string;
  center: LatLng;
  timeZone: string;
  /** The local date there, YYYY-MM-DD. */
  today: string;
  city: string | null;
  /** The city and its best-known neighborhoods and towns, from Wikipedia. */
  areas: string[];
}

export const timeZoneAt = (at: LatLng): string => tzlookup(at.lat, at.lng);

export function whereIs(cell: string, around: Pick<Surroundings, "city" | "areas">, now = new Date()): Where {
  const center = cellCenter(cell);
  const timeZone = timeZoneAt(center);
  return { cell, center, timeZone, today: localDateOf(now, timeZone), city: around.city, areas: around.areas };
}

const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });

/** The lines of a prompt that say where and when. Pure; tested. */
export function areaText(w: Where): string {
  return `AREA: within ${LOOK_RADIUS_M / 1000} km of ${w.center.lat.toFixed(2)}, ${w.center.lng.toFixed(2)}, ` +
    `which includes ${JSON.stringify(w.areas)}\n` +
    `TODAY: ${weekday(w.today)} ${w.today}, time zone ${w.timeZone}`;
}
