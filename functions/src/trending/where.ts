// The area a collector is working on, and how it is described to Claude.

import tzlookup from "@photostructure/tz-lookup";
import type { AreaDoc } from "./areas";
import { cellCenter, type LatLng } from "./cells";
import { localDateOf } from "./recurrence";

/** How far around the middle of a cell to look. Reaches a little past its corners. */
export const LOOK_RADIUS_M = 8_000;

export interface Where {
  cell: string;
  center: LatLng;
  timeZone: string;
  /** The local date there, YYYY-MM-DD. */
  today: string;
  city: string | null;
  /** Cities and neighborhoods in the area, best known first, from Wikipedia. */
  names: string[];
}

export const timeZoneAt = (at: LatLng): string => tzlookup(at.lat, at.lng);

export function whereIs(cell: string, area: Pick<AreaDoc, "city" | "names">, now = new Date()): Where {
  const center = cellCenter(cell);
  const timeZone = timeZoneAt(center);
  return { cell, center, timeZone, today: localDateOf(now, timeZone), city: area.city ?? null, names: area.names ?? [] };
}

const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });

/** The lines of a prompt that say where and when. Pure; tested. */
export function areaText(w: Where): string {
  return `AREA: within ${LOOK_RADIUS_M / 1000} km of ${w.center.lat.toFixed(2)}, ${w.center.lng.toFixed(2)}, ` +
    `which includes ${JSON.stringify(w.names)}\n` +
    `TODAY: ${weekday(w.today)} ${w.today}, time zone ${w.timeZone}`;
}
