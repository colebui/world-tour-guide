// Stand-ins for everything the backend talks to, so the real handlers can be timed without
// spending money or touching production. Each request carries a timing profile from recorded.json,
// and every stand-in takes as long as the real service took in that request.
//
// Loaded with `node --require` BEFORE the backend, by replay.mjs.

const { AsyncLocalStorage } = require("node:async_hooks");
const Module = require("node:module");

const requests = new AsyncLocalStorage();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const now = () => requests.getStore();

/** What was assumed because the traces don't show it. Printed with the results. */
const ASSUMED = {
  // For the requests as they were recorded. Two OpenAI narrations fit "2,495 ms + 5.1 ms per character"
  // exactly. The five ElevenLabs ones don't show a start-up time, so one second is assumed. It hardly
  // matters for the old code, which had each narration made in one piece. How long the voices take
  // now has been measured (`voices` in recorded.json).
  speechStartMs: { standard: 2495, premium: 1000 },
  // The recorded upload is two calls, "save" and "make public". Their split isn't recorded.
  makePublicMs: 80,
  uploadStartMs: 100,
  // Opening a saved guide never asked Wikipedia for anything. When it does now, these are the
  // middle values of the other requests.
  wikiApi: 250,
  wikiSummary: 35,
  // One article with all of its text, which came later than the recordings too. Measured on 2026-12-26:
  // 63 to 79 ms, right after searches that took 173 to 741.
  wikiArticle: 100,
  // The web search for pop culture (popCulture.ts), also newer. It took 4.2 to 5.4 s in the first
  // five guides that were timed with it as it is now.
  webSearch: 5_000,
};

// ---- Firestore ---------------------------------------------------------------------------------

/** The first call on a new server also opens the connection; every other call waits for that. */
async function databaseCall(ms) {
  const { profile, state } = now();
  if (profile.db.firstRead) await (state.connected ??= wait(profile.db.firstRead - profile.db.read));
  await wait(ms);
}

/** What a write answers with. */
const written = () => ({ writeTime: { toMillis: () => Date.now() } });

class Ref {
  constructor(path) { this.path = path; this.id = path.split("/").pop(); }
  collection(name) { return new Collection(`${this.path}/${name}`); }
  peek() {
    const data = now().state.docs.get(this.path);
    return { ref: this, id: this.id, exists: data !== undefined, data: () => data, get: (k) => data?.[k] };
  }
  put(data, merge) {
    const { docs } = now().state;
    docs.set(this.path, merge ? { ...docs.get(this.path), ...data } : data);
  }
  async get() { await databaseCall(now().profile.db.read); return this.peek(); }
  async set(data, opts) { await databaseCall(now().profile.db.write); this.put(data, opts?.merge); return written(); }
  async update(data) { await databaseCall(now().profile.db.write); this.put(data, true); return written(); }
}
class Collection {
  constructor(path) { this.path = path; }
  doc(id = Math.random().toString(36).slice(2)) { return new Ref(`${this.path}/${id}`); }
}
const database = {
  collection: (name) => new Collection(name),
  doc: (path) => new Ref(path),
  settings() {},
  async getAll(...refs) {
    const list = refs.filter((r) => r instanceof Ref);
    await databaseCall(now().profile.db.read);
    return list.map((r) => r.peek());
  },
  async runTransaction(fn) {
    const { profile, state } = now();
    const writes = [];
    const result = await fn({
      get: (ref) => ref.get(),
      getAll: (...refs) => database.getAll(...refs),
      set: (ref, data, opts) => { writes.push(() => ref.put(data, opts?.merge)); },
      update: (ref, data) => { writes.push(() => ref.put(data, true)); },
    });
    // One recorded request lost its first commit to a parallel request and had to try again.
    const retry = state.retried ? 0 : profile.db.commitRetry ?? 0;
    state.retried = true;
    await databaseCall(profile.db.commit + retry);
    writes.forEach((w) => w());
    return result;
  },
  batch() {
    const writes = [];
    const later = (write) => { writes.push(write); return batch; };
    const batch = {
      create: (ref, data) => later(() => ref.put(data)),
      set: (ref, data, opts) => later(() => ref.put(data, opts?.merge)),
      update: (ref, data) => later(() => ref.put(data, true)),
      delete: () => batch,
      commit: async () => { await databaseCall(now().profile.db.write); writes.forEach((w) => w()); },
    };
    return batch;
  },
};

// ---- Narration, uploads ------------------------------------------------------------------------

/** One silent MP3 frame: 128 kbps, 44.1 kHz, mono, 26 milliseconds. */
const FRAME = Buffer.alloc(417);
FRAME.set([0xff, 0xfb, 0x90, 0xc0]);
const FRAMES_PER_CHARACTER = 44_100 / 1152 / 15; // speech runs at about 15 characters a second

/** Provider time for a piece of text: a fixed start plus a rate, measured or matching the recorded total. */
async function speak(characters) {
  const { profile, state } = now();
  const start = ASSUMED.speechStartMs[profile.tier];
  const voice = profile.voice ?? { startMs: start, perCharacterMs: (profile.speech.ms - start) / profile.speech.characters };
  await wait(voice.startMs + voice.perCharacterMs * characters);
  state.spoken += characters;
  return Buffer.concat(Array(Math.ceil(characters * FRAMES_PER_CHARACTER)).fill(FRAME));
}

const bucket = {
  name: "bench-bucket",
  file: () => ({
    async save(data) {
      const { ms, bytes } = now().profile.upload;
      if (!ms) return;
      const perByte = (ms - ASSUMED.makePublicMs - ASSUMED.uploadStartMs) / bytes;
      await wait(ASSUMED.uploadStartMs + perByte * data.length);
    },
    makePublic: () => wait(now().profile.upload.ms ? ASSUMED.makePublicMs : 0),
  }),
};

class OpenAI {
  audio = { speech: { create: async ({ input }) => ({ arrayBuffer: async () => { const b = await speak(input.length); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); } }) } };
}

// ---- The guide the pretend model writes ----------------------------------------------------------

const SENTENCE = "Look up and the old stone still holds the evening light, much as it did for the people who built it. ";
const prose = (length) => {
  const text = SENTENCE.repeat(Math.ceil(length / SENTENCE.length) + 1).slice(0, Math.max(1, length - 1)).trimEnd();
  return text.padEnd(Math.max(1, length - 1), "x") + ".";
};

/** One sentence. It never ends in "L.", which the backend would take for an initial. */
const sentence = (length) => prose(length).replaceAll(". L", ", l");
/** An introduction whose sentences end after as many characters as in the one that was timed. */
const introduction = (ends) => ends.map((end, n) => sentence(n ? end - ends[n - 1] - 1 : end)).join(" ");

/**
 * Sections in the proportions of ten real guides, with `characters` of narration in total. In the guides that Claude
 * writes now, the introduction and the chapter after it are shorter. So the introduction comes with its own length
 * (`claude` in recorded.json), and the next chapter has as much as it usually had in those.
 */
function guideText({ characters, summary = 155, intro, ends }) {
  const chapters = characters - 90 - (intro ?? 0); // 90: the spoken lead-ins
  const history = intro ? Math.min(390, Math.round(chapters * 0.24)) : null; // and "A bit of history." before it
  const rest = chapters - history;
  const part = (share) => Math.max(20, Math.round((intro ? rest / 0.6 : rest) * share));
  return {
    place_id: "ChIJ_bench_place_000000000",
    name: "The Clock Tower",
    tone: "neutral",
    summary: prose(summary),
    tour_guide_intro: intro ? introduction(ends) : prose(part(0.21)),
    notification_blurb: prose(85),
    notify_worthy: true,
    richness_score: 88,
    tags: ["architecture", "history", "landmark", "views"],
    confidence: "high",
    photo_queries: ["Clock Tower at night", "Clock Tower facade", "Clock Tower bell", "Clock Tower square"],
    // An ordinary place may have nothing but an introduction.
    ...(rest > 0 && {
      history: prose(history ?? part(0.19)),
      fun_facts: [1, 2, 3, 4].map(() => prose(part(0.04))),
      stories: [1, 2].map(() => ({ title: "A long night", body: prose(part(0.07) - 14) })),
      details: [1, 2].map(() => ({ heading: "The south door", body: prose(part(0.06) - 16) })),
      significance: prose(part(0.065)),
      visiting_tips: [1, 2, 3, 4].map(() => prose(part(0.0285))),
    }),
  };
}

/** The same guide as labeled text, in the two replies that the backend asks for (see prompt.ts). */
function asSections(g) {
  const list = (items) => items.map((i) => `- ${i}`).join("\n");
  const beginning = [`[tone] ${g.tone}`, `[summary]\n${g.summary}`, `[intro]\n${g.tour_guide_intro}`, "[name] is the Clock Tower"].join("\n");
  const chapters = g.history ? [
    `[history]\n${g.history}`, `[significance]\n${g.significance}`,
    ...g.stories.map((s) => `[story] ${s.title}\n${s.body}`), `[facts]\n${list(g.fun_facts)}`,
    ...g.details.map((d) => `[detail] ${d.heading}\n${d.body}`), `[tips]\n${list(g.visiting_tips)}`,
  ] : [];
  const rest = [
    ...chapters, `[blurb] ${g.notification_blurb}`, `[worthy] yes`, `[score] ${g.richness_score}`,
    `[tags] ${g.tags.join(", ")}`, `[confidence] ${g.confidence}`,
  ].join("\n");
  return { beginning, rest };
}

/** Claude's answer after a web search that found nothing. */
async function searchReply(body) {
  await wait(ASSUMED.webSearch);
  const events = [
    { type: "message_start", message: { id: "msg_search", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 800, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_bench", name: "report", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"finds":[]}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20, server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 } } },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** Reads a value off the line through `points`, such as how many characters were there after 900 ms. */
function along(points, x) {
  const next = points.findIndex(([at], n) => n > 0 && at >= x);
  const [[x1, y1], [x2, y2]] = next > 0 ? points.slice(next - 1, next + 1) : points.slice(-2);
  return y1 + ((x - x1) * (y2 - y1)) / (x2 - x1);
}

/** Streams a guide as fast as the recorded model wrote it, at an even pace between the moments that were timed. */
function modelReply(body) {
  if (body.tools) return searchReply(body);
  const { profile: { llm, speech }, state } = now();
  const guide = guideText(speech);
  // Structured output keeps required fields first, in schema order.
  const json = JSON.stringify(guide);
  // The old version asks for everything at once, as JSON.
  const part = body.output_config?.format ? null : body.messages.length > 1 ? "rest" : "beginning";
  const text = part ? asSections(guide)[part] : json;
  // Claude's two replies were timed one by one. GPT-4o was asked for the JSON then, so its time is for all of that.
  const { firstText, words, opening, total } = llm[part] ?? llm;
  // Nobody sees the labels, and Claude needs a moment for them before it writes the first word of the summary.
  const labels = words ? text.indexOf("[summary]\n") + "[summary]\n".length : 0;
  const written = [[words ?? firstText, labels], [total, (llm[part] ? text : json).length]];
  // A moment that was timed in the introduction: when the next sentence had begun, so after a space and its first letter.
  if (opening) written.splice(1, 0, [opening, text.indexOf("[intro]\n") + "[intro]\n".length + speech.opening + 2]);
  const finished = along(written.map(([ms, characters]) => [characters, ms]), text.length);
  state.modelCalls += 1;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const began = performance.now();
      const send = (type, data) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
      send("message_start", { message: { id: "msg_bench", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 800, output_tokens: 0 } } });
      const write = (from, to) => send("content_block_delta", { index: 0, delta: { type: "text_delta", text: text.slice(from, to) } });
      await wait(firstText);
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      if (labels) {
        write(0, labels);
        await wait(words - firstText);
      }
      for (let sent = labels; sent < text.length; ) {
        const due = Math.min(text.length, Math.max(sent + 4, Math.floor(along(written, performance.now() - began))));
        write(sent, due);
        sent = due;
        if (sent < text.length) await wait(8);
      }
      await wait(began + finished - performance.now());
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: llm.outputTokens } });
      send("message_stop", {});
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

// ---- Google, Wikipedia, Commons, ElevenLabs, OpenAI and Claude over HTTP ----------------------------

const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const PLACE = { title: "The Clock Tower", lat: 51.5, lon: -0.12 };
const INTRO = prose(900);
const thumbnail = (n) => `https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Clock_Tower_${n}.jpg/960px-Clock_Tower_${n}.jpg`;
const imageInfo = (n) => ({
  url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/Clock_Tower_${n}.jpg`, thumburl: thumbnail(n), thumbwidth: 960, thumbheight: 640,
  width: 4000, height: 2667, mime: "image/jpeg", extmetadata: { Artist: { value: "A photographer" }, LicenseShortName: { value: "CC BY-SA 4.0" } },
});

async function answer(url, init = {}) {
  const { profile, state } = now();
  const u = new URL(url);
  const q = u.searchParams;
  switch (u.host) {
    case "places.googleapis.com":
      await wait(profile.places);
      return json({
        displayName: { text: PLACE.title }, location: { latitude: PLACE.lat, longitude: PLACE.lon },
        types: ["tourist_attraction"], userRatingCount: profile.tier === "premium" ? 50_000 : 900,
        addressComponents: [{ longText: "London", types: ["locality"] }, { longText: "United Kingdom", types: ["country"] }],
      });
    // Two kinds of call were recorded: a search in the API, and a ready-made page summary. Every API
    // call but the one for an article's text takes as long as the search did, and the list of pictures
    // as long as the summary.
    // Measured side by side on 2026-12-24, searches with and without the article's text took the
    // same time, and the credits of pictures half as long, so this errs on the slow side.
    case "en.wikipedia.org": {
      if (u.pathname.startsWith("/api/rest_v1/page/summary/")) {
        await wait(profile.wikiSummary);
        return json({ title: PLACE.title, extract: INTRO, content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Clock_Tower" } } });
      }
      if (u.pathname.startsWith("/api/rest_v1/page/media-list/")) {
        await wait(profile.wikiSummary ?? ASSUMED.wikiSummary);
        return json({ items: [0, 1, 2, 3, 4].map((n) => ({ title: `File:Clock_Tower_${n}.jpg`, type: "image", leadImage: n === 0, showInGallery: true })) });
      }
      const search = profile.wikiApi ?? ASSUMED.wikiApi;
      await wait(q.has("titles") && q.get("prop").startsWith("extracts") ? Math.min(search, ASSUMED.wikiArticle) : search);
      if (q.has("redirects") && !state.articleHasItsName) return json({ query: { pages: [{ title: q.get("titles"), missing: true }] } });
      if (q.get("list") === "geosearch") return json({ query: { geosearch: [{ title: PLACE.title, dist: 12 }] } });
      if (q.get("list") === "search") return json({ query: { search: [{ title: PLACE.title }] } });
      if (q.get("prop") === "imageinfo") {
        const pages = q.get("titles").split("|").map((title, n) => ({ title: title.replaceAll("_", " "), imagerepository: "shared", imageinfo: [imageInfo(n)] }));
        return json({ query: { pages } });
      }
      return json({ query: { pages: [{
        pageid: 1, index: 1, title: PLACE.title, extract: INTRO, coordinates: [{ lat: PLACE.lat, lon: PLACE.lon }],
        fullurl: "https://en.wikipedia.org/wiki/Clock_Tower",
      }] } });
    }
    case "commons.wikimedia.org": {
      const n = state.commonsCalls++;
      await wait(profile.commons.length ? profile.commons[n % profile.commons.length] : 430);
      // Six of the seven new guides got no photos for any of their searches.
      const pages = (profile.photosFound ? [0, 1, 2] : []).map((i) => ({ pageid: n * 10 + i + 1, index: i + 1, title: `File:Clock Tower ${n * 10 + i + 1}.jpg`, imageinfo: [imageInfo(n * 10 + i + 1)] }));
      return json({ query: { pages: q.get("formatversion") === "2" ? pages : Object.fromEntries(pages.map((p) => [p.pageid, p])) } });
    }
    case "api.elevenlabs.io":
    case "api.openai.com": {
      const body = JSON.parse(init.body);
      const mp3 = await speak((body.text ?? body.input).length);
      return new Response(mp3, { headers: { "content-type": "audio/mpeg" } });
    }
    case "api.anthropic.com":
      return modelReply(JSON.parse(init.body));
    default:
      throw new Error(`the replay has no stand-in for ${u.host}`);
  }
}

globalThis.fetch = (input, init) => answer(typeof input === "string" ? input : input.url ?? String(input), init);

// ---- Put them in place of the real modules -------------------------------------------------------

const realLoad = Module._load;
const replaced = new Map();
Module._load = function (request, parent, isMain) {
  const make = {
    "firebase-admin/firestore": () => ({ ...realLoad.call(this, request, parent, isMain), getFirestore: () => database, initializeFirestore: () => database }),
    "firebase-admin/storage": () => ({ getStorage: () => ({ bucket: () => bucket }) }),
    "firebase-admin/auth": () => ({ getAuth: () => ({ verifyIdToken: async () => { await wait(now().profile.auth); return { uid: "bench-user" }; } }) }),
    "firebase-admin/app-check": () => ({ getAppCheck: () => ({ verifyToken: async () => ({}) }) }),
    openai: () => OpenAI,
  }[request];
  if (!make) return realLoad.apply(this, arguments);
  if (!replaced.has(request)) replaced.set(request, make());
  return replaced.get(request);
};
for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ELEVENLABS_API_KEY", "GOOGLE_API_KEY"]) process.env[key] = "bench";
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.ANTHROPIC_AUTH_TOKEN;

module.exports = { requests, guideText, ASSUMED };
