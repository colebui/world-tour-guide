import { test } from "node:test";
import assert from "node:assert/strict";
import { cellCenter, cellOf, cellsWithin, distanceMeters, distanceToCell, isLatLng, MAX_CELLS } from "./cells";

const timesSquare = { lat: 40.758, lng: -73.9855 };

test("a point is always inside its own cell", () => {
  for (const p of [timesSquare, { lat: -33.857, lng: 151.215 }, { lat: 0.01, lng: -0.01 }, { lat: 51.5, lng: 0 }]) {
    const c = cellCenter(cellOf(p));
    assert.ok(Math.abs(c.lat - p.lat) <= 0.0501 && Math.abs(c.lng - p.lng) <= 0.0501, JSON.stringify({ p, c }));
  }
});

test("a circle's cells cover every point in it, own cell first", () => {
  for (const [center, radius] of [[timesSquare, 1500], [timesSquare, 12_000], [{ lat: 64.147, lng: -21.94 }, 8000]] as const) {
    const cells = cellsWithin(center, radius);
    assert.equal(cells[0], cellOf(center));
    for (let deg = 0; deg < 360; deg += 5) {
      const lat = center.lat + ((radius * 0.99) / 111_320) * Math.cos((deg * Math.PI) / 180);
      const lng = center.lng + ((radius * 0.99) / 111_320 / Math.cos((center.lat * Math.PI) / 180)) * Math.sin((deg * Math.PI) / 180);
      assert.ok(cells.includes(cellOf({ lat, lng })), `${radius} m at ${deg} degrees`);
    }
  }
});

test("a walk reads few cells, and nothing reads more than the cap", () => {
  assert.ok(cellsWithin(timesSquare, 1500).length <= 4);
  assert.ok(cellsWithin({ lat: 89, lng: 10 }, 25_000).length <= MAX_CELLS);
});

test("cells join up across the date line", () => {
  assert.equal(cellOf({ lat: -17.6, lng: 180 }), cellOf({ lat: -17.6, lng: -180 }));
  const fiji = cellsWithin({ lat: -17.65, lng: 179.99 }, 5000);
  assert.ok(fiji.includes(cellOf({ lat: -17.65, lng: -179.99 })));
});

test("a cell is as far away as its nearest spot", () => {
  for (const from of [timesSquare, { lat: 48.99, lng: 2.31 }, { lat: -17.65, lng: 179.99 }, { lat: 69.68, lng: 18.96 }]) {
    for (const cell of cellsWithin(from, 9_000)) {
      const [south, west] = [cellCenter(cell).lat - 0.05, cellCenter(cell).lng - 0.05];
      let nearest = Infinity;
      for (let i = 0; i <= 50; i++) for (let j = 0; j <= 50; j++) {
        nearest = Math.min(nearest, distanceMeters(from, { lat: south + i / 500, lng: west + j / 500 }));
      }
      const distance = distanceToCell(from, cell);
      assert.ok(distance <= nearest + 1 && distance > nearest - 200, `${cell}: ${distance}, and a spot in it at ${nearest}`);
    }
  }
});

test("distance and coordinate checks", () => {
  assert.ok(Math.abs(distanceMeters(timesSquare, { lat: 40.7484, lng: -73.9857 }) - 1068) < 10);
  assert.equal(isLatLng(40, -74), true);
  assert.equal(isLatLng("40", -74), false);
  assert.equal(isLatLng(NaN, 0), false);
  assert.equal(isLatLng(91, 0), false);
});
