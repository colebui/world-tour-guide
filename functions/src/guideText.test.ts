// Tests for reading the model's labeled text: a finished guide, the same guide while it is still
// being written, sloppy replies, and what is read aloud.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  beginningOf, finishGuide, forVoice, LABELS, openingLength, popSources, readGuide, readSections, toAnnouncements, toChapter,
  toGuide, toPronunciations,
} from "./guideText";
import { buildUserPrompt, guideRequest, SYSTEM_PROMPT } from "./prompt";

const REPLY = `[tone] playful
[summary]
A round tower with a crooked clock.
[say] Leominster = Lemster
[intro]
Look up. The clock is wrong, and has been since 1911.

Nobody dares to fix it.
[name] is the Crooked Clock
[history]
Built in 1822.
[story] The night watchman
He set it by his own watch.
[story] The storm
It stopped at noon. [2]
[pop]
- A spy hangs from it in a movie
- In 2023 half of TikTok set its watch by it. [12]
[facts]
- It leans 2 degrees.
- The bell weighs
  three tons.
[detail] The south door
Oak, and very heavy.
[tips]
- Come at noon
[blurb] The clock that is always wrong
[worthy] yes
[score] 72
[tags] tower, history, views
[confidence] high`;

test("a finished reply becomes a guide with the fields the app reads", () => {
  assert.deepEqual(finishGuide(readSections(REPLY, true)), {
    tone: "playful",
    summary: "A round tower with a crooked clock.",
    tour_guide_intro: "Look up. The clock is wrong, and has been since 1911.\n\nNobody dares to fix it.",
    history: "Built in 1822.",
    stories: [
      { title: "The night watchman", body: "He set it by his own watch." },
      { title: "The storm", body: "It stopped at noon." },
    ],
    pop_culture: ["A spy hangs from it in a movie", "In 2023 half of TikTok set its watch by it."],
    fun_facts: ["It leans 2 degrees.", "The bell weighs three tons."],
    details: [{ heading: "The south door", body: "Oak, and very heavy." }],
    visiting_tips: ["Come at noon"],
    notification_blurb: "The clock that is always wrong",
    notify_worthy: true,
    richness_score: 72,
    tags: ["tower", "history", "views"],
    confidence: "high",
  });
});

test("a line of pop culture goes with the web page that its number stands for", () => {
  const pages = ["https://one.example", "https://two.example"];
  const sources = (...lines: string[]) => {
    const sections = readSections(`[pop]\n${lines.map((l) => `- ${l}`).join("\n")}`, true);
    return { texts: toGuide(sections).pop_culture, pages: popSources(sections, pages), spoken: toChapter(sections[0])?.spoken };
  };
  assert.deepEqual(sources("It's in a song. [2]", "It's a meme.", "It's in a game [1, 2]."), {
    texts: ["It's in a song.", "It's a meme.", "It's in a game."], pages: [pages[1], null, pages[0]],
    spoken: "Now for some pop culture. It's in a song. It's a meme. It's in a game.",
  });
  assert.deepEqual(sources("[1]", "It's in a [sic] song. [ 1 ]").pages, [pages[0]]); // a number alone is no line
  assert.equal(sources("It's a meme.", "It's in a song. [3]").pages, undefined); // there is no third page
  assert.equal(popSources(readSections("[facts]\n- It leans. [1]", true), pages), undefined);
});

test("cut anywhere, a reply gives a readable part of the same guide", () => {
  const whole = toGuide(readSections(REPLY, true));
  for (let n = 0; n <= REPLY.length; n++) {
    const part = toGuide(readSections(REPLY.slice(0, n), false));
    if (part.summary) assert.ok(whole.summary!.startsWith(part.summary), `cut at ${n}: ${part.summary}`);
    if (part.history) assert.ok(whole.history!.startsWith(part.history), `cut at ${n}: ${part.history}`);
    // Labels, half labels, dashes and the numbers of web pages never reach the screen.
    assert.doesNotMatch(JSON.stringify(part), /\[(s|h|i|n|p|t|b|w|f|d|c)[a-z]*(\]|")|\[\d+(\]|")| \["|"- /, `cut at ${n}`);
    // Short values appear once they are complete, not letter by letter.
    if (part.richness_score !== undefined) assert.equal(part.richness_score, 72);
    if (part.tone !== undefined) assert.equal(part.tone, "playful");
    if (part.confidence !== undefined) assert.equal(part.confidence, "high");
  }
});

test("small slips in the layout are forgiven", () => {
  const guide = finishGuide(readSections([
    "Here is your guide:", "", "**[Tone]** Respectful.", "## [summary] **A quiet garden.**", "[INTRO]:", "Sit down for a", "moment.",
    "[facts]", "One fact.", "Another fact.", "[tips]", "1. Bring water.", "2) Wear a hat.", "[worthy] No", "[score] 140 points", "[tags] garden",
  ].join("\r\n"), true));
  assert.equal(guide.tone, "respectful");
  assert.equal(guide.summary, "A quiet garden.");
  assert.equal(guide.tour_guide_intro, "Sit down for a moment.");
  assert.deepEqual(guide.fun_facts, ["One fact.", "Another fact."]);
  assert.deepEqual(guide.visiting_tips, ["Bring water.", "Wear a hat."]);
  assert.equal(guide.notify_worthy, false);
  assert.equal(guide.richness_score, 100);
  assert.equal(guide.confidence, "low"); // left out, so the careful value
});

test("a reply without the parts every guide needs is refused", () => {
  assert.throws(() => finishGuide(readSections("I can't help with that.", true)), /no summary or intro/);
  assert.throws(() => finishGuide(readSections("[summary]\nJust this.", true)), /no summary or intro/);
  const beginning = "[tone] playful\n[summary] S.\n[intro] I.";
  for (const rest of ["", "There is nothing more to tell.", "[intro] I."]) {
    assert.throws(() => finishGuide(readGuide(beginning, rest, true)), /nothing after the intro/);
  }
  assert.equal(finishGuide(readGuide(beginning, "[score] 5", true)).richness_score, 5); // enough for a laundromat
});

test("the second reply goes on from the intro, whatever else the first one says", () => {
  const beginning = REPLY.slice(0, REPLY.indexOf("\n[history]"));
  const replies = {
    "as asked": beginning,
    "blank lines around it": `\n${beginning}\n\n`,
    "words before it": `Here is the beginning:\n${beginning}`,
    "it goes on": REPLY,
    "it goes on, in another layout": REPLY.replace("[history]", "**[History]**").replaceAll("\n", "\r\n"),
    "other sections between its own": beginning.replace("[summary]", "[tags] clock\n[summary]").replace("[intro]", "[blurb]\nSee it.\n[intro]"),
    "a label too many": beginning.replace("[summary]", "[summary]\n[summary]").replace("[intro]", "[intro]\n\n**[Intro]**"),
    "it starts all over again": `${REPLY}\n${REPLY.replaceAll("clock", "bell")}`,
  };
  for (const [what, reply] of Object.entries(replies)) {
    assert.equal(beginningOf(reply), beginning, what);
    // The reader and the narrator had the same, as the same sections, while the first reply came.
    const sections = readGuide(reply, "", false);
    assert.deepEqual(sections.map((s) => s.label), ["tone", "summary", "say", "intro", "name"], what);
    assert.deepEqual(toGuide(sections), toGuide(readGuide(beginning, "", false)), what);
  }
  for (const reply of ["", "I don't know this place.", "[summary] S.", "[summary] S.\n[intro]\n[history] H.", REPLY.slice(beginning.length)]) {
    assert.equal(beginningOf(reply), null);
  }
});

test("empty sections leave no trace: the database refuses undefined", () => {
  const guide = finishGuide(readSections("[summary] S.\n[intro] I.\n[history]\n[facts]\n[tips]\n- \n[tags]", true));
  assert.deepEqual(Object.keys(guide).filter((k) => ["history", "fun_facts", "visiting_tips"].includes(k)), []);
  assert.equal(Object.values(guide).includes(undefined as never), false);
});

test("a guide comes in two replies, and each one gives only its own sections", () => {
  const cut = REPLY.indexOf("[history]");
  const [beginning, rest] = [REPLY.slice(0, cut), REPLY.slice(cut)];
  const whole = finishGuide(readSections(REPLY, true));
  assert.deepEqual(finishGuide(readGuide(beginning, rest, true)), whole);
  // The first reply went on too long, and the second one starts all over again.
  assert.deepEqual(finishGuide(readGuide(REPLY.replace("1822", "1900"), REPLY.replaceAll("clock", "bell").replace(rest.replaceAll("clock", "bell"), rest), true)), whole);
  // The narrator can speak all of the intro once the name begins or, without one, when the first reply ends.
  const introDone = (first: string, second: string | null) => readGuide(first, second, false).find((s) => s.label === "intro")!.done;
  const nameless = beginning.slice(0, beginning.indexOf("\n[name]"));
  assert.deepEqual([introDone(beginning, null), introDone(nameless, null), introDone(nameless, "")], [true, false, true]);
});

test("the prompt asks for every section we read, in that order", () => {
  const asked = [...SYSTEM_PROMPT.matchAll(/^\[(\w+)\]/gm)].map((m) => m[1]);
  assert.deepEqual(asked.slice(0, LABELS.length), [...LABELS]);
});

test("each of the two requests asks for what is read from its reply", () => {
  const everything = LABELS.map((label) => `[${label}] x`).join("\n");
  const first = readGuide(everything, null, false).map((s) => s.label);
  const [say, ...second] = readGuide("", everything, true).map((s) => s.label);
  assert.equal(say, "say"); // the only one that can be in both
  assert.deepEqual([...first, ...second], [...LABELS]);
  const [question, , followUp] = guideRequest({ name: "Cafe" }, "[tone] playful").messages;
  const asked = (message: unknown) => [...JSON.stringify(message).matchAll(/\[(\w+)\]/g)].map((m) => m[1]);
  assert.deepEqual(asked(question), first); // "only [tone], [summary], [say] if a name needs it, [intro] and [name]"
  assert.deepEqual(asked(followUp), [second[0], second[second.length - 1], say]); // "from [history] to [confidence]"
});

test("the prompt holds what we know about the place and nothing about the request", () => {
  const prompt = buildUserPrompt({ name: "Big Ben", types: ["tourist_attraction"], lat: 51.5, lng: -0.12, wikipediaExtract: "A clock." });
  assert.match(prompt, /name: Big Ben/);
  assert.match(prompt, /^<wikipedia_article>\nA clock\.\n<\/wikipedia_article>\n/);
  assert.doesNotMatch(prompt, /undefined/);
  assert.match(buildUserPrompt({ name: "Cafe" }), /^There is no Wikipedia article/);
  assert.doesNotMatch(buildUserPrompt({ name: "Cafe" }), /undefined|<wikipedia_article>/);
});

test("the examples in the prompt are written the way we read a reply", () => {
  const examples = [...SYSTEM_PROMPT.matchAll(/<example[^>]*>\n([\s\S]*?)<\/example>/g)].map((m) => readSections(m[1], true));
  assert.equal(examples.length, 5);
  for (const { label, heading, body } of examples.flat()) {
    const lines = body.trim().split("\n");
    if (label === "pop") assert.ok(lines.every((line) => line.startsWith("- ")), label);
    else assert.ok(lines[0] && lines.length === 1, heading || label);
  }
});

test("chapters are read aloud with a lead-in and full stops", () => {
  const chapters = readSections(REPLY, true).flatMap((s) => toChapter(s) ?? []);
  assert.deepEqual(chapters.map((c) => c.title), [
    "Welcome", "A bit of history", "The night watchman", "The storm", "Pop culture", "Fun facts", "The south door", "Tips for visiting",
  ]);
  assert.equal(chapters[1].spoken, "A bit of history. Built in 1822.");
  assert.equal(chapters[2].spoken, "The night watchman. He set it by his own watch.");
  assert.equal(chapters[4].spoken, "Now for some pop culture. A spy hangs from it in a movie. In 2023 half of TikTok set its watch by it.");
  assert.equal(chapters[5].spoken, "Here are some fun facts. It leans 2 degrees. The bell weighs three tons.");
  assert.equal(chapters[7].spoken, "A few tips for visiting. Come at noon.");
});

test("the lines that point a place out use the name that people say", () => {
  const lines = (written: string) => toAnnouncements(readSections(`[name] ${written}`, true), "Piazza di Spagna");
  assert.deepEqual(lines("are the Spanish Steps"), {
    nearby: "Nearby are the Spanish Steps.",
    ahead: "Up ahead are the Spanish Steps.",
    left: "On your left are the Spanish Steps.",
    right: "On your right are the Spanish Steps.",
    name: "The Spanish Steps.",
  });
  const said = (written: string) => [lines(written).ahead, lines(written).name];
  assert.deepEqual(said("is Big Ben."), ["Up ahead is Big Ben.", "Big Ben."]);
  assert.deepEqual(said("Up ahead is Pike Place Market"), ["Up ahead is Pike Place Market.", "Pike Place Market."]);
  // When it isn't there or isn't only a name, Google's name has to do.
  for (const slip of ["", "the Spanish Steps", "are the Spanish Steps\n\nThey have 135 steps.", `are ${"very ".repeat(20)}long`]) {
    assert.deepEqual(said(slip), ["Up ahead is Piazza di Spagna.", "Piazza di Spagna."], slip);
  }
});

test("the voice gets the names that locals say differently in a spelling that works", () => {
  const say = (written: string) => readSections(`[say] ${written}`, true).flatMap(toPronunciations);
  const names = say("Gruene = Green; Houston Street = House-ton Street\n- **Manchaca** = \"MAN-shack.\"");
  const spoken = (text: string) => forVoice(text, names);
  assert.equal(spoken("Up ahead is Gruene Hall."), "Up ahead is Green Hall.");
  assert.equal(spoken("Henry Gruene's gin. \"Gruene!\"\n\nManchaca Road."), "Henry Green's gin. \"Green!\"\n\nman-shack Road.");
  // The city in Texas is another Houston, and a name inside another one is another name.
  assert.equal(spoken("From Houston to Houston Street, past the Gruenewald"), "From Houston to House-ton Street, past the Gruenewald");
  // A sentence about how it's said would make no sense otherwise.
  const about = "Gruene is pronounced \"green.\" New Yorkers say HOUSE-ton when they mean Houston Street.";
  assert.equal(spoken(`${about} That's Gruene.`), `${about} That's Green.`);
  const otherwise = "Manchaca is pronounced \"MAN-chack.\" Yes, it's spelled Gruene.";
  assert.equal(spoken(`${otherwise} That's Manchaca.`), `${otherwise} That's man-shack.`);
  const local = "The big street is Manchaca, but Austinites say MAN-shuck. To sound local, say Gruene as \"gree-EN.\"";
  assert.equal(spoken(`${local} That's Gruene.`), `${local} That's Green.`);
  assert.equal(forVoice("Gruene Hall", []), "Gruene Hall");

  const more = say("St. Mary Axe = Simmery Axe (yes, really), Bexar = Bear.");
  assert.deepEqual(more, [{ name: "St. Mary Axe", said: "Simmery Axe" }, { name: "Bexar", said: "Bear" }]);
  assert.equal(forVoice("30 St. Mary Axe isn't in Bexar County.", more), "30 Simmery Axe isn't in Bear County.");
  for (const slip of ["", "none", "Gruene", "Gruene =", "= Green", "Gruene = Gruene", "Gruene = /ɡriːn/", "a = b = c"]) {
    assert.deepEqual(say(slip), [], slip);
  }
});

test("the opening ends at a real sentence end", () => {
  const text = "St. Paul's was built by Mr. Wren in the U.S. style. It has a dome! Look up";
  const first = "St. Paul's was built by Mr. Wren in the U.S. style.";
  assert.equal(openingLength(text, 10, false), first.length);
  assert.equal(openingLength(text, first.length + 1, false), (first + " It has a dome!").length);
  assert.equal(openingLength(text, 200, false), 0); // not enough text yet
  assert.equal(openingLength(text, 200, true), text.length); // and none will come
  assert.equal(openingLength("It opened at 9.30 and closed", 5, false), 0);
  assert.equal(openingLength("It ended.", 5, false), 0); // more of the sentence may follow: "It ended.5"
});
