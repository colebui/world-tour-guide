// The map is split into a fixed grid of 0.1 degree cells (about 11 km tall). One Firestore document
// per cell holds everything that is hot or on there, so the app reads an area in one round trip.

const CELLS_PER_DEGREE = 10;
const METERS_PER_DEGREE = 111_320;
/** Never read more documents than this for one request. */
export const MAX_CELLS = 25;

export interface LatLng {
  lat: number;
  lng: number;
}

const wrapLng = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;

export function isLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/** e.g. "407_-740" for Times Square. */
export function cellOf({ lat, lng }: LatLng): string {
  return `${Math.floor(lat * CELLS_PER_DEGREE)}_${Math.floor(wrapLng(lng) * CELLS_PER_DEGREE)}`;
}

export function cellCenter(cell: string): LatLng {
  const [y, x] = cell.split("_").map(Number);
  return { lat: (y + 0.5) / CELLS_PER_DEGREE, lng: (x + 0.5) / CELLS_PER_DEGREE };
}

export function distanceMeters(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** How far the nearest spot of a cell is. For a point inside, that's nothing. */
export function distanceToCell(from: LatLng, cell: string): number {
  const middle = cellCenter(cell), half = 0.5 / CELLS_PER_DEGREE;
  const within = (offset: number) => Math.min(half, Math.max(-half, offset));
  return distanceMeters(from, { lat: middle.lat + within(from.lat - middle.lat), lng: middle.lng + within(wrapLng(from.lng - middle.lng)) });
}

/** Every cell that the box around a circle touches, the center's own cell first, then nearest first. */
export function cellsWithin(center: LatLng, radiusM: number): string[] {
  const dLat = radiusM / METERS_PER_DEGREE;
  const dLng = Math.min(180, dLat / Math.max(0.01, Math.cos((center.lat * Math.PI) / 180)));
  const cells = new Map<string, number>([[cellOf(center), -1]]);
  const step = 1 / CELLS_PER_DEGREE;
  const rows = Math.ceil((2 * dLat) / step) + 1;
  const cols = Math.min(MAX_CELLS, Math.ceil((2 * dLng) / step) + 1);
  for (let i = 0; i <= rows; i++) {
    const lat = Math.min(center.lat + dLat, center.lat - dLat + i * step);
    if (Math.abs(lat) > 90) continue;
    for (let j = 0; j <= cols; j++) {
      const lng = wrapLng(Math.min(center.lng + dLng, center.lng - dLng + j * step));
      const id = cellOf({ lat, lng });
      if (!cells.has(id)) cells.set(id, distanceMeters(center, cellCenter(id)));
    }
  }
  return [...cells].sort((a, b) => a[1] - b[1]).slice(0, MAX_CELLS).map(([id]) => id);
}
