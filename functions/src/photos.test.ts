// Tests for choosing photos: which pictures of an article are worth showing, how they are credited,
// and what happens when there is no article or Wikimedia turns us down.
// Run: npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configureTracing } from "./tracing";
import { findPhotos, pickCandidates, rank, withoutTracking, type FilePage } from "./photos";

configureTracing({ register: false, sink: async () => undefined });
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Answers each request with the first reply whose key is in its address, and keeps the addresses. */
function mockFetch(replies: Record<string, object | number>) {
  const urls: URL[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(new URL(url));
    const reply = Object.entries(replies).find(([key]) => decodeURIComponent(url).includes(key))?.[1] ?? 404;
    return typeof reply === "number"
      ? new Response("Too many requests", { status: reply, headers: { "content-type": "text/plain", "retry-after": "0" } })
      : new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return urls;
}

const image = (title: string, over = {}) => ({ title: `File:${title}`, type: "image", showInGallery: true, leadImage: false, ...over });

/** A file the way the API describes it. Commons adds tracking to its links. */
const file = (title: string, { year = "2015-06-01", width = 4000, height = 3000, local = false, artist = "<a href='x'>Ann &amp; Bo</a>" } = {}): FilePage => ({
  title: `File:${title}`,
  imagerepository: local ? "local" : "shared",
  imageinfo: [{
    url: `https://upload.wikimedia.org/a/${title}`, thumburl: `https://upload.wikimedia.org/thumb/${title}/1280px-${title}?utm_source=x&utm_campaign=y`,
    width, height, mime: title.endsWith("png") ? "image/png" : "image/jpeg",
    extmetadata: { Artist: { value: artist }, LicenseShortName: { value: "CC BY-SA 4.0" }, DateTimeOriginal: { value: year } },
  }],
});

test("looks at the main picture first, then at photos named after the place", () => {
  const picked = pickCandidates([
    image("Lobby.jpg"),
    image("Tower_Bridge_at_dusk.jpg"),
    image("London_skyline.jpg", { leadImage: true }),
    image("TowerBridgeOpen2012.JPG"),
  ], ["tower", "bridge"]);
  assert.deepEqual(picked.map((p) => p.title), ["File:London_skyline.jpg", "File:Tower_Bridge_at_dusk.jpg", "File:TowerBridgeOpen2012.JPG", "File:Lobby.jpg"]);
});

test("leaves out maps, drawings, old prints, sounds and files that aren't photos", () => {
  // Real file names from the articles of famous places.
  const names = [
    "Tower_plan.jpg", "Engraving_of_the_Tower.jpg", "Tower_1889.jpg", "Caricature_Gustave_Eiffel.png", "Logo_Tower.svg",
    "Tower_ticket_front.jpg", "Portrait_of_the_architect.jpg", "Tower,_sketch.jpg", "Tower.webm",
  ];
  assert.deepEqual(pickCandidates(names.map((n) => image(n)), ["tower"]), []);
  assert.deepEqual(pickCandidates([image("Tower.jpg", { showInGallery: false }), image("Tower.jpg", { type: "video" })], ["tower"]), []);
  assert.equal(pickCandidates([image("Tower_in_1998.jpg")], ["tower"]).length, 1);
  assert.deepEqual(pickCandidates([image("Tower_Logo.jpg", { leadImage: true })], ["tower"]), []); // some articles begin with one
});

test("the best four are recent, sharp, named after the place and free to use", () => {
  const photos = rank([
    file("Tower in the fog.jpg", { year: "1921" }),
    file("Staircase.jpg", { year: "unknown" }),
    file("Tower tiny.jpg", { width: 640, height: 480 }),
    file("Tower on a stamp of a company.jpg", { local: true }),
    file("Tower strip.jpg", { width: 9000, height: 1000 }),
    file("Visitors.jpg"),
    file("Tower front.jpg"),
    { ...file("Skyline.jpg", { width: 900, height: 600 }), isLead: true },
    file("Tower.png"),
    file("Tower back.jpg"),
  ], ["tower"]);
  assert.deepEqual(photos.map((p) => /px-(.*)$/.exec(p.url)![1]), ["Skyline.jpg", "Tower%20front.jpg", "Tower%20back.jpg", "Tower%20in%20the%20fog.jpg"]);
  assert.deepEqual(photos[1], {
    url: "https://upload.wikimedia.org/thumb/Tower%20front.jpg/1280px-Tower%20front.jpg", // tracking removed
    source: "Wikimedia Commons", attribution: "Ann & Bo", license: "CC BY-SA 4.0", width: 4000, height: 3000,
  });
});

test("an article's photos take two requests", async () => {
  const urls = mockFetch({
    "/media-list/Big_Ben": { items: [image("Big_Ben_2020.jpg", { leadImage: true }), image("Big_Ben_clock_face.jpg")] },
    "prop=imageinfo": { query: { pages: [file("Big Ben clock face.jpg"), file("Big Ben 2020.jpg")] } },
  });
  const { photos, failed } = await findPhotos({ name: "Big Ben" }, "Big Ben");
  assert.equal(failed, false);
  assert.deepEqual(photos.map((p) => /px-(.*)$/.exec(p.url)![1]), ["Big%20Ben%202020.jpg", "Big%20Ben%20clock%20face.jpg"]);
  assert.equal(urls.length, 2);
  assert.equal(urls[1].searchParams.get("titles"), "File:Big_Ben_2020.jpg|File:Big_Ben_clock_face.jpg");
});

test("without an article, only photos taken there and named after the place count", async () => {
  const urls = mockFetch({ "commons.wikimedia.org": { query: { pages: [file("Franklin Barbecue line.jpg"), file("Franklin Street.jpg"), file("Barbecue.jpg")] } } });
  const { photos } = await findPhotos({ name: "Franklin Barbecue", lat: 30.27, lng: -97.73 }, null);
  assert.equal(photos.length, 1);
  assert.match(photos[0].url, /Franklin%20Barbecue%20line/);
  assert.equal(urls[0].searchParams.get("gsrsearch"), "filetype:bitmap nearcoord:1km,30.27,-97.73 franklin barbecue");
  // Somewhere unknown there is nothing to go by.
  assert.deepEqual(await findPhotos({ name: "Franklin Barbecue" }, null), { photos: [], failed: false });
  assert.equal(urls.length, 1);
});

test("a refusal is reported as a failure, an empty answer isn't", async () => {
  mockFetch({ "/media-list/": 403 });
  assert.deepEqual(await findPhotos({ name: "Big Ben" }, "Big Ben"), { photos: [], failed: true });
  mockFetch({ "/media-list/": { items: [] } });
  assert.deepEqual(await findPhotos({ name: "Big Ben" }, "Big Ben"), { photos: [], failed: false });
});

test("only tracking is removed from a link", () => {
  assert.equal(withoutTracking("https://x.org/a.jpg?width=800&utm_source=y"), "https://x.org/a.jpg?width=800");
  assert.equal(withoutTracking("not a url"), "not a url");
});
