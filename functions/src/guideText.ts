// Reads the labeled text the model writes, in two replies (see prompt.ts), and turns it into a guide.
//
// It works on a half-finished reply too, so the same code feeds the live view while the model is
// writing, the narrator as each section is finished, and the saved guide at the end. It forgives
// small slips such as **[summary]**, a missing dash in a list or text before the first label.

export const LABELS = [
  "tone", "summary", "say", "intro", "name", "history", "significance", "story", "pop", "facts", "detail", "tips",
  "blurb", "worthy", "score", "tags", "confidence",
] as const;
export type Label = (typeof LABELS)[number];

export interface Section {
  label: Label;
  /** What follows the label on its own line: a story's title, or a short value such as the tone. */
  heading: string;
  body: string;
  /** False while the model is still writing this section. */
  done: boolean;
}

/** The part of a saved guide that the model writes. Field names are what the app reads. */
export interface GuideText {
  tone: "playful" | "neutral" | "respectful";
  summary: string;
  tour_guide_intro: string;
  notification_blurb: string;
  notify_worthy: boolean;
  richness_score: number;
  tags: string[];
  confidence: "high" | "medium" | "low";
  history?: string;
  significance?: string;
  stories?: { title: string; body: string }[];
  /** Movies, shows, games, songs, memes and trends. */
  pop_culture?: string[];
  /** The web page behind each line of `pop_culture`, and null for what Claude knew by itself. Missing when there is none. */
  pop_culture_sources?: (string | null)[];
  fun_facts?: string[];
  details?: { heading: string; body: string }[];
  visiting_tips?: string[];
}

const LABEL_LINE = new RegExp(`^[\\s*#>]*\\[\\s*(${LABELS.join("|")})\\s*\\][\\s*:]*(.*)$`, "i");

/** Splits a reply into its sections. `finished` says whether the model is done writing. */
export function readSections(reply: string, finished: boolean): Section[] {
  const lines = reply.split(/\r?\n/);
  // The last line may be the start of a label that hasn't fully arrived ("[his").
  if (!finished && /^[\s*#>]*\[[^\]]*$/.test(lines[lines.length - 1])) lines.pop();
  const sections: Section[] = [];
  for (const line of lines) {
    const label = LABEL_LINE.exec(line);
    if (label) {
      sections.push({ label: label[1].toLowerCase() as Label, heading: plain(label[2]), body: "", done: true });
    } else if (sections.length) {
      sections[sections.length - 1].body += `${line}\n`;
    }
  }
  if (sections.length && !finished) sections[sections.length - 1].done = false;
  return sections;
}

/** What the first of a guide's two replies is asked for. The second one has all the others, and can add to [say]. */
const BEGINNING: readonly Label[] = ["tone", "summary", "say", "intro", "name"];
const isBeginning = (s: Section) => BEGINNING.includes(s.label);

/** The sections of the first reply, without any that are empty, weren't asked for yet or come twice. */
function readBeginning(reply: string, finished: boolean): Section[] {
  const sections = readSections(reply, finished).filter((s) => isBeginning(s) && (s.heading || s.body.trim()));
  return sections.filter((s) => s === sections.find((first) => first.label === s.label));
}

/** The first reply as the second one goes on from it, or null if the summary or the intro is missing. */
export function beginningOf(reply: string): string | null {
  const sections = readBeginning(reply, true);
  const { summary, tour_guide_intro } = toGuide(sections);
  if (!summary || !tour_guide_intro) return null;
  return sections.map((s) => `${`[${s.label}] ${s.heading}`.trim()}\n${s.body}`).join("").trim();
}

/**
 * The sections of a guide from its two replies, as far as they have come. `rest` is null until the
 * first reply is complete. A section that turns up in the wrong reply is left out, so nothing is
 * shown or spoken twice.
 */
export function readGuide(beginning: string, rest: string | null, finished: boolean): Section[] {
  const more = readSections(rest ?? "", finished).filter((s) => s.label === "say" || !isBeginning(s));
  return [...readBeginning(beginning, rest !== null), ...more];
}

const plain = (s: string) => s.replace(/\*\*|__/g, "").trim();

/** The number of the find on the web that something comes from, as in "[2]", also when it's only half written. */
const FIND_NUMBER = /\s*\[\s*(\d*)[\d,\s]*(?:\]|$)/g;
/** Nobody sees or hears those numbers, not even when one turns up outside of the pop culture. */
const unnumbered = (text: string) => text.replace(FIND_NUMBER, "");

/** One text with blank lines between paragraphs. A single line break is just a wrapped line. */
const prose = (s: Section) =>
  [s.heading, ...s.body.split(/\n\s*\n/)].map((p) => unnumbered(plain(p).replace(/\s*\n\s*/g, " "))).filter(Boolean).join("\n\n");

const BULLET = /^\s*(?:[-*•–]|\d+[.)])\s+/;

/** One entry per line. With dashes, a line without one continues the entry before it. */
function entriesOf(s: Section): string[] {
  const lines = [s.heading, ...s.body.split("\n")].filter((l) => l.trim());
  const dashed = lines.some((l) => BULLET.test(l));
  const entries: string[] = [];
  for (const line of lines) {
    const text = plain(line.replace(BULLET, ""));
    if (dashed && entries.length && !BULLET.test(line)) entries[entries.length - 1] += ` ${text}`;
    else entries.push(text);
  }
  return entries.filter((e) => /[\p{L}\p{N}]/u.test(e));
}

/** Each entry with the number of the find that it comes from, or 0. */
const numbered = (s: Section) => entriesOf(s).flatMap((entry) => {
  const text = unnumbered(entry);
  return text ? [{ text, find: Number([...entry.matchAll(FIND_NUMBER)][0]?.[1] ?? 0) }] : [];
});
const list = (s: Section) => numbered(s).map((entry) => entry.text);

/**
 * The page behind each line of pop culture, or null for what the model knew by itself. `pages` are the
 * ones of the finds it was given (prompt.ts). Undefined when no line comes from any of them.
 */
export function popSources(sections: Section[], pages: readonly string[]): (string | null)[] | undefined {
  const sources = sections.filter((s) => s.label === "pop").slice(-1).flatMap(numbered).map(({ find }) => pages[find - 1] ?? null);
  return sources.some(Boolean) ? sources : undefined;
}

/** The first of `words` that a short value starts with, for example "yes" in "Yes, easily". */
const word = <W extends string>(s: Section, words: readonly W[]): W | undefined => {
  const value = `${s.heading} ${s.body}`.trim().toLowerCase();
  return words.find((w) => value.startsWith(w));
};

/** Everything that can be shown so far. Short values only count once their section is complete. */
export function toGuide(sections: Section[]): Partial<GuideText> {
  const guide: Partial<GuideText> = {};
  for (const s of sections) {
    switch (s.label) {
      case "summary": guide.summary = prose(s) || undefined; break;
      case "intro": guide.tour_guide_intro = prose(s) || undefined; break;
      case "history": guide.history = prose(s) || undefined; break;
      case "significance": guide.significance = prose(s) || undefined; break;
      case "story": (guide.stories ??= []).push({ title: s.heading, body: prose({ ...s, heading: "" }) }); break;
      case "detail": (guide.details ??= []).push({ heading: s.heading, body: prose({ ...s, heading: "" }) }); break;
      case "pop": guide.pop_culture = list(s); break;
      case "facts": guide.fun_facts = list(s); break;
      case "tips": guide.visiting_tips = list(s); break;
      default: if (s.done) readValue(s, guide);
    }
  }
  // Leave out what is empty: the database refuses undefined, and the app shows what is present.
  for (const key of Object.keys(guide) as (keyof GuideText)[]) {
    const value = guide[key];
    if (value === undefined || (Array.isArray(value) && !value.length)) delete guide[key];
  }
  return guide;
}

function readValue(s: Section, guide: Partial<GuideText>): void {
  switch (s.label) {
    case "tone": guide.tone = word(s, ["playful", "neutral", "respectful"] as const); break;
    case "blurb": guide.notification_blurb = prose(s) || undefined; break;
    case "worthy": guide.notify_worthy = word(s, ["yes", "true"] as const) !== undefined; break;
    case "score": {
      const score = parseInt(`${s.heading} ${s.body}`, 10);
      if (Number.isFinite(score)) guide.richness_score = Math.min(100, Math.max(0, score));
      break;
    }
    case "tags": guide.tags = prose(s).split(/[,\n]/).map((t) => t.replace(BULLET, "").trim()).filter(Boolean); break;
    case "confidence": guide.confidence = word(s, ["high", "medium", "low"] as const); break;
  }
}

/** The finished guide. Throws if the model left out what every guide needs. */
export function finishGuide(sections: Section[]): GuideText {
  const guide = toGuide(sections);
  if (!guide.summary || !guide.tour_guide_intro) throw new Error("the model's reply has no summary or intro");
  // Even the plainest place gets a score. A guide is saved for everyone, so half of one is an error.
  if (sections.every(isBeginning)) throw new Error("the model wrote nothing after the intro");
  return {
    // "When in doubt, choose this" is the rule the model gets too.
    tone: "respectful",
    notification_blurb: "",
    notify_worthy: false,
    richness_score: 0,
    tags: [],
    confidence: "low",
    ...(guide as Pick<GuideText, "summary" | "tour_guide_intro">),
  };
}

// ---- Reading aloud -------------------------------------------------------------------------------

export interface Chapter {
  /** The same titles the app shows (PlaceContent.swift, `chapters`). */
  title: string;
  spoken: string;
}

const sentence = (s: string) => (/[.!?…]["'”’)]*$/.test(s) ? s : `${s}.`);

/** How a section is read aloud, or null for the ones that are only data. */
export function toChapter(s: Section): Chapter | null {
  const say = (title: string, lead: string, text: string) =>
    text ? { title, spoken: lead ? `${sentence(lead)} ${text}` : text } : null;
  switch (s.label) {
    case "intro": return say("Welcome", "", prose(s));
    case "history": return say("A bit of history", "A bit of history", prose(s));
    case "significance": return say("Why it matters", "Why it matters", prose(s));
    case "story": return say(s.heading || "A story", s.heading, prose({ ...s, heading: "" }));
    case "pop": return say("Pop culture", "Now for some pop culture", list(s).map(sentence).join(" "));
    case "facts": return say("Fun facts", "Here are some fun facts", list(s).map(sentence).join(" "));
    case "detail": return say(s.heading || "Look closer", s.heading, prose({ ...s, heading: "" }));
    case "tips": return say("Tips for visiting", "A few tips for visiting", list(s).map(sentence).join(" "));
    default: return null;
  }
}

/** What is said to point a place out, such as "On your left is the Colosseum." The last one is only its name. */
export type Announcements = Record<"nearby" | "ahead" | "left" | "right" | "name", string>;

/**
 * The lines that point a place out. The model writes what comes after "Up ahead", because it knows what people
 * call the place, and whether that takes a "the" or an "are". If it wrote something else, Google's name has to do.
 */
export function toAnnouncements(sections: Section[], googleName: string): Announcements {
  const written = sections.filter((s) => s.label === "name").map(prose)[0] ?? "";
  const [, verb, name] = /^(?:up ahead )?(is|are) (.{1,80})$/i.exec(written) ?? ["", "is", googleName];
  const line = (start: string) => sentence(`${start} ${verb.toLowerCase()} ${name}`);
  return {
    nearby: line("Nearby"),
    ahead: line("Up ahead"),
    left: line("On your left"),
    right: line("On your right"),
    name: sentence(name.replace(/^the /, "The ")),
  };
}

/** A name, and how to spell it so that a voice says it the way the people there do, such as "Gruene" and "Green". */
export interface Pronunciation {
  name: string;
  said: string;
}

/** The names in a [say] section, as in "Gruene = Green; Houston Street = House-ton Street". Anything else in it is ignored. */
export function toPronunciations(s: Section): Pronunciation[] {
  const written = `${s.heading}\n${s.body}`.replace(/\([^)]*\)/g, ""); // as in "Gruene = Green (like the color)"
  return written.split(/[;,\n]/).flatMap((pair) => {
    const tidy = plain(pair.replace(BULLET, "")).replace(/["“”]/g, "").replace(/\.$/, "");
    const [name, said = "", ...more] = tidy.split("=").map((side) => side.trim());
    if (more.length || name === said || !/^\p{L}.{0,39}$/u.test(name) || !/^[a-z][a-z'’ -]{0,39}$/i.test(said)) return [];
    // A loud syllable, as in "Bur-GUN-dee", puts the stress in the right place. A whole word like that could get spelled out.
    return [{ name, said: said.replace(/(?<![\w-])[A-Z]{2,}(?![\w-])/g, (loud) => loud.toLowerCase()) }];
  });
}

/** Finds any of these as a whole word, so not inside of a longer one. */
const wholeWords = (words: string[], flags: string) => {
  const any = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${any})(?![\\p{L}\\p{N}])`, flags);
};

/** Found in sentences about a name itself, which can spell its sound another way than the [say] section does. */
const ABOUT_A_NAME = /\bpronounc|\bspell(?:ed|ing)\b/i;

/**
 * A text for the voice, with the names spelled the way they're said. In a sentence that explains a name, as in
 * "Gruene is pronounced green" or "New Yorkers say HOUSE-ton for Houston Street", it stays the way it's written.
 */
export function forVoice(text: string, pronunciations: readonly Pronunciation[]): string {
  if (!pronunciations.length) return text;
  const spellings = new Map(pronunciations.map(({ name, said }) => [name, said]));
  const names = wholeWords([...spellings.keys()].sort((a, b) => b.length - a.length), "gu"); // the longest one that fits
  const sentenceEnd = /[.!?…]["'”’)]*\s/;
  return text.replace(names, (name, at: number) => {
    const said = spellings.get(name)!;
    const onlySaid = said.split(" ").filter((word) => !name.split(" ").includes(word));
    const before = text.slice(0, at).split(sentenceEnd).at(-1);
    const after = text.slice(at + name.length).split(sentenceEnd)[0];
    const others = `${before} ${after}`;
    return ABOUT_A_NAME.test(others) || wholeWords(onlySaid, "iu").test(others) ? name : said;
  });
}

const SHORT_FORMS = /(?:^|[\s("'“‘])(?:St|Ste|Mt|Ft|Dr|Mr|Mrs|Ms|Jr|Sr|Prof|Gen|Col|Capt|Lt|Sgt|Rev|Gov|Sen|Pres|No|vs|ca?|e\.g|i\.e|\p{Lu}(?:\.\p{Lu})*)\.$/u;

/**
 * Where the opening of a text ends: after the first full sentence that takes it past `min`
 * characters. Returns 0 while there is no such sentence yet. `finished` says no more text will come.
 */
export function openingLength(text: string, min: number, finished: boolean): number {
  const end = /[.!?…]["'”’)]*(?=\s+["'“‘(]?[\p{Lu}\p{N}])/gu;
  for (let match = end.exec(text); match; match = end.exec(text)) {
    const length = match.index + match[0].length;
    if (length >= min && !SHORT_FORMS.test(text.slice(0, length))) return length;
  }
  return finished ? text.length : 0;
}
