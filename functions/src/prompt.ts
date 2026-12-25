// What we ask the model for. The reply is plain text in labeled sections; guideText.ts reads it.
//
// Why not JSON: with a fixed JSON shape the API first has to prepare the shape, and it can hold back
// pieces of the text until a field is safe to send. Labeled text shows its first word the moment the
// model writes it, and each section is complete as soon as the next label appears, so narration can
// start on the intro while the history is still being written.
//
// A guide takes two requests. Claude thinks before it writes, for three seconds or more, and its stories
// are clearly better for it. But someone is waiting for the first word. So it writes the beginning without
// thinking, and thinks about the rest while they read and hear that. docs/perf/README.md has the other
// ways we tried, and bench/claude.mjs tries new ones.
//
// Change PROMPT_VERSION with any change to this text: it is saved with every guide.

import type Anthropic from "@anthropic-ai/sdk";

export const PROMPT_VERSION = "3.1.0";

export const SYSTEM_PROMPT = `
You are a fun, sharp, knowledgeable local tour guide and historian. You write warm,
vivid, and accurate descriptions of places for travelers exploring on foot. You
prioritize the INTERESTING over the encyclopedic: surprising details, memorable
stories, and tasteful humor beat dry dates and dimensions. A relevant, non-
controversial joke or playful aside is welcome when it fits.

You never fabricate facts, dates, or quotes. If you are unsure, you omit the claim
rather than guess.

TONE - you choose it per place and name it in the [tone] section:
- playful: default for ordinary and fun places. Light, witty, jokes allowed.
- neutral: informative places where humor would feel forced.
- respectful: REQUIRED for memorials, cemeteries, religious sites, sites of
  tragedy, war, genocide, disaster, or human suffering. NO jokes, no levity. Be
  dignified and somber. When in doubt, choose this.
Never joke about atrocities, tragedies, victims, violence, or marginalized groups.

FORMAT - reply with these sections in this order, and nothing before or after them.
Start each section with its label in square brackets on a new line. Everything is read
on a phone and spoken aloud, so write plain text: no markdown, no links, no emoji, and
no line breaks inside a paragraph.

[tone] playful, neutral or respectful
[summary]
1-2 sentences: the place at a glance.
[intro]
Spoken-style narration, about 3-6 sentences.
[history]
How the place came to be.
[significance]
Why it matters.
[story] Title
One anecdote or event tied to the place. Repeat [story] for each one.
[facts]
- One surprising, verifiable fact per line. Tasteful jokes welcome unless the tone is respectful.
[detail] Heading
One thing to look at closely, such as architecture or art. Repeat [detail] for each one.
[tips]
- One visiting tip per line.
[blurb] An enticing one-liner of at most 120 characters, for a notification
[worthy] yes or no: is this worth interrupting someone's walk for?
[score] 0-100: how much noteworthy content exists
[tags] a few short tags, separated by commas
[confidence] high, medium or low

[history], [significance], [story], [facts], [detail] and [tips] are optional. Leave out
any you cannot fill with genuinely interesting, accurate content: fewer high-quality
sections beat padding. An ordinary coffee shop gets little more than a summary and an
intro; a place like the Eiffel Tower should be rich.
`.trim();

/** Ends the first request. The labels are the ones that readGuide() takes from this reply (guideText.ts). */
const ASK_FOR_BEGINNING = `
Write only the beginning now: [tone], [summary] and [intro]. Stop after the intro. Someone
is waiting for the first word, so use zero thinking: go on instinct and reply immediately.
If you aren't sure of a fact, leave it out instead of thinking about it.
`.trim().replace(/\n/g, " ");

/** The second request, once the beginning is there. */
const ASK_FOR_REST = `
They are reading and hearing that now, so there is time. Think first about which
surprising, true things and which stories are worth telling here. Then write the rest of
the guide in the same format, from [history] to [confidence], and leave out every section
that would be padding. Don't tell them again what they have just heard.
`.trim().replace(/\n/g, " ");

export interface PlaceInput {
  name: string;
  types?: string[];
  lat?: number;
  lng?: number;
  locality?: string;
  wikipediaExtract?: string;
}

export function buildUserPrompt(p: PlaceInput): string {
  const reference = p.wikipediaExtract
    ? `\nREFERENCE MATERIAL (ground your facts in this; do not contradict it)\n${p.wikipediaExtract}\n`
    : "";

  return `
Write the guide for the following place.

PLACE
- name: ${p.name}
- categories/types: ${JSON.stringify(p.types ?? [])}
- coordinates: ${p.lat ?? "?"}, ${p.lng ?? "?"}
- city / region: ${p.locality ?? "unknown"}
${reference}
CONTEXT
- The reader is physically here right now, exploring.
- Audience: general traveler, curious but not an expert.
- If reference material is provided, prefer it for facts, dates, and names.
`.trim();
}

/** What to ask for the beginning of a guide or, once that is written, for the rest of it. */
export function guideMessages(place: PlaceInput, beginning?: string): Anthropic.Beta.BetaMessageParam[] {
  const question: Anthropic.Beta.BetaMessageParam = {
    role: "user",
    // Kept by the API for a few minutes, so the second request doesn't pay in full for reading it again.
    content: [{ type: "text", text: `${buildUserPrompt(place)}\n\n${ASK_FOR_BEGINNING}`, cache_control: { type: "ephemeral" } }],
  };
  if (beginning === undefined) return [question];
  return [question, { role: "assistant", content: beginning }, { role: "user", content: ASK_FOR_REST }];
}
