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

/** The line of a prompt that says when. With the day of the week, which most pages give and Claude would have to work out. */
export const todayText = (today: string, timeZone: string) => `TODAY: ${weekday(today)} ${today}, time zone ${timeZone}`;

/**
 * The lines of a prompt that say where and when. With a distance in it, Claude leaves places out by its own
 * guess of how far they are. So the searches for events get the names alone, if there are any. Pure; tested.
 */
export function areaText(w: Where, namesOnly = false): string {
  const around = `within ${LOOK_RADIUS_M / 1000} km of ${w.center.lat.toFixed(2)}, ${w.center.lng.toFixed(2)}, which includes `;
  return `AREA: ${namesOnly && w.areas.length ? "" : around}${JSON.stringify(w.areas)}\n${todayText(w.today, w.timeZone)}`;
}
