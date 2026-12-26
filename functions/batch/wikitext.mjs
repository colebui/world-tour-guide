// Turns an article's source text into plain text. Wikipedia sends 50 sources in one answer, but plain text only
// one article at a time, and thousands of requests would be too many.

/** Templates that hold words of a sentence. All others are boxes, notes and sources. */
const KEEP = {
  convert: (p) => (/^(to|and|by|-|–|x|×)$/.test(p[1] ?? "") ? `${p[0]} ${p[1]} ${p[2]} ${p[3] ?? ""}` : `${p[0]} ${p[1] ?? ""}`),
  lang: (p) => p[1], transliteration: (p) => p.at(-1), nowrap: (p) => p[0], nobr: (p) => p[0], circa: (p) => `c. ${p[0] ?? ""}`,
  "c.": (p) => `c. ${p[0] ?? ""}`, quote: (p) => p[0], blockquote: (p) => p[0], "quote box": () => "", inflation: () => "",
  ill: (p) => p[0], "interlanguage link": (p) => p[0], abbr: (p) => p[0], em: (p) => p[0], ship: (p) => p.slice(0, 2).join(" "),
  snd: () => " – ", spaced: () => " – ", ndash: () => "–", mdash: () => "—", "'": () => "'", ordinal: (p) => p[0], frac: (p) => p.join("/"),
  "£": (p) => `£${p[0] ?? ""}`, gbp: (p) => `£${p[0] ?? ""}`, us$: (p) => `$${p[0] ?? ""}`, usd: (p) => `$${p[0] ?? ""}`, "€": (p) => `€${p[0] ?? ""}`, eur: (p) => `€${p[0] ?? ""}`,
};
KEEP.cvt = KEEP.convert;

function template(inside) {
  const [first, ...rest] = inside.split("|");
  const name = first.trim().toLowerCase();
  const values = rest.map((p) => p.trim()).filter((p) => !/^[\w -]+=/.test(p)).map((p) => p.replace(/^\d+\s*=\s*/, ""));
  const make = KEEP[name] ?? (/^lang-/.test(name) ? (p) => p[0] : null);
  if (!make) return "";
  if (!values.length && /quote/.test(name)) return rest.find((p) => /^\s*(text|quote)\s*=/.test(p))?.replace(/^[^=]*=/, "") ?? "";
  return make(values) ?? "";
}

export function plainText(source) {
  let text = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref\b[^>]*\/>/gi, "").replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi, "")
    .replace(/<(gallery|math|timeline|imagemap|score)\b[\s\S]*?<\/\1>/gi, "");
  // The innermost ones first, again and again.
  for (let before = ""; before !== text;) { before = text; text = text.replace(/\{\{([^{}]*)\}\}/g, (_, inside) => template(inside)); }
  for (let before = ""; before !== text;) { before = text; text = text.replace(/\{\|(?:(?!\{\|)[\s\S])*?\|\}/g, ""); }
  // Pictures can have links in their captions, so links go first.
  text = text.replace(/\[\[(?!\s*(?:File|Image|Category)\s*:)(?:[^[\]|]*\|)?([^[\]]*)\]\]/gi, "$1").replace(/\[\[\s*(?:File|Image|Category)\s*:[^[\]]*\]\]/gi, "");
  text = text.replace(/\[(?:https?:)?\/\/[^\s\]]+\s*([^\]]*)\]/g, "$1").replace(/'{2,}/g, "").replace(/<br\s*\/?>/gi, " ").replace(/<\/?[a-z][^>]*>/gi, "");
  text = text.replace(/&nbsp;/g, " ").replace(/&ndash;/g, "–").replace(/&mdash;/g, "—").replace(/&amp;/g, "&").replace(/&thinsp;/g, " ");
  // The lists at the end hold nothing to tell.
  const end = text.search(/^==\s*(See also|References|Notes|Notes and references|Citations|External links|Further reading|Bibliography|Sources|Footnotes)\s*==\s*$/im);
  if (end > 0) text = text.slice(0, end);
  return text.replace(/\(\s*[,;]?\s*\)/g, "").replace(/[^\S\n]+/g, " ").replace(/ ([,.;])/g, "$1").replace(/\n{3,}/g, "\n\n").trim();
}
