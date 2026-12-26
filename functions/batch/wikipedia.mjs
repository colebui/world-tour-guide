// Asks Wikipedia, slowly and one thing at a time.

/** Wikipedia lets a program that doesn't say whose it is ask ten times a minute. */
const USER_AGENT = "guide-batch/1.0", MS_BETWEEN = 6_300;
export const PER_REQUEST = 50;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let next = 0;
export async function wikipedia(params) {
  for (let attempt = 0; ; attempt++) {
    await sleep(Math.max(0, next - Date.now()));
    next = Date.now() + MS_BETWEEN;
    const res = await fetch("https://en.wikipedia.org/w/api.php", {
      method: "POST",
      headers: { "User-Agent": USER_AGENT },
      body: new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params }),
      signal: AbortSignal.timeout(60_000),
    }).catch((err) => ({ ok: false, status: String(err) }));
    const json = res.ok ? await res.json() : null;
    if (json && !json.error) return json; // "Search is currently too busy" has status 200 as well
    if (attempt >= 4) throw new Error(`Wikipedia answered ${json?.error.code ?? res.status}`);
    await sleep((Number(res.headers?.get("retry-after")) || 15) * 1000);
  }
}

/** The source text of articles: page id -> text. A long answer leaves out the last ones, so those are asked for again. */
export async function sources(ids) {
  const texts = new Map();
  for (let left = ids; left.length;) {
    const json = await wikipedia({ prop: "revisions", rvprop: "content", rvslots: "main", pageids: left.slice(0, PER_REQUEST).join("|") });
    for (const page of json.query?.pages ?? []) if (page.revisions?.[0]) texts.set(page.pageid, page.revisions[0].slots.main.content);
    const rest = left.filter((id) => !texts.has(id));
    if (rest.length === left.length) break;
    left = rest;
  }
  return texts;
}
