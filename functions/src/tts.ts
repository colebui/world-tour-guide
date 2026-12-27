// Narration. Speaks a guide chapter by chapter while the model is still writing it, so the first
// sentences can be heard long before the whole recording is ready.
//
//   standard places   OpenAI (tts-1-hd, "nova")
//   famous places     ElevenLabs (more natural)
//
// A guide keeps two files: the opening, which is ready first, and the whole narration, which begins
// with that same opening. A phone plays the opening and carries on in the whole one. When nothing can
// be spoken the guide has no recording, and the app reads it with the phone's own voice.
//
// The opening is only a sentence or two, so whoever opens a guide while it's being written gets longer ones
// after it, each as soon as it is ready, and their phone carries on in those until the whole narration is
// there. Once the intro is over, the model may still be thinking about the rest, and then someone is waiting
// again. So the next chapter too is spoken in two parts, and its first sentences don't wait for the others.
//
// The voice reads some names wrong that every local knows, such as Gruene, which is said "Green". The model
// writes those down with a spelling that works (the [say] section), and only the voice gets that one.
//
// Five short files point the place out: "Up ahead is the Colosseum." They are for a mode that starts
// guides by itself while people walk, and no app plays them yet. Each line is spoken as a whole, with
// the name in it. Joining "Up ahead is" with a name recorded apart saves a cent at most, and the voice
// drags out the "is" when nothing comes after it.

import { createHash } from "node:crypto";
import * as logger from "firebase-functions/logger";
import { SpanKind, type Span } from "@opentelemetry/api";
import {
  forVoice, openingLength, toChapter, toPronunciations, type Announcements, type Pronunciation, type Section,
} from "./guideText";
import { joinMp3 } from "./mp3";
import { ELEVENLABS_API_KEY, OPENAI_API_KEY } from "./secrets";
import { recordUsage, type UsageContext } from "./usage";
import { A, inSpan, markError, startSpan, within } from "./tracing";

/** What a guide's narration adds to its record. Field names are what the app reads. */
export interface Narration {
  audio_url: string;
  /** The opening on its own, for a quick start. The whole narration continues at `audio_intro_ms`. */
  audio_intro_url: string;
  audio_intro_ms: number;
  /** Where each chapter starts, under the titles the app shows. */
  audio_chapters: { title: string; ms: number }[];
  /** The lines that point the place out, without any that couldn't be recorded. */
  announcements: Partial<Record<keyof Announcements, { text: string; audio_url: string }>>;
}
export type Opening = Pick<Narration, "audio_intro_url" | "audio_intro_ms">;

/**
 * The first part of a chapter runs to the first sentence end after this many characters. That is usually 7 to 11
 * seconds of speech, and the next part is there before they are over.
 */
export const OPENING_CHARACTERS = 100;
/**
 * How many chapters are spoken in two parts, because someone may be waiting for them: the intro and the next one. The
 * next one isn't when all of it is there already. One more text for the voice would only hold up the end then.
 */
const IN_TWO_PARTS = 2;
/** One opening for each of those parts. */
const OPENINGS = 2 * IN_TWO_PARTS;
const CHAPTER_PAUSE_MS = 400;
const SPEECH_TIMEOUT_MS = 45_000;
const MAX_ATTEMPTS = 3;
/** Saving a recording takes 0.6 s at most, but one on the live server took ten. A second try starts after this long. */
const SAVING_IS_SLOW_MS = 2_000;
/** Speech is billed by the character. A normal guide has 1,000 to 3,000. */
const MAX_CHARACTERS = 6_000;

// ---- The two voices ------------------------------------------------------------------------------

/** Lets a fixed number of calls run at once, across every guide on this server. The lowest `turn` goes first. */
class Slots {
  private waiting: { turn: number; go: () => void }[] = [];
  constructor(private free: number) {}
  async run<T>(turn: number, work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((go) => {
      const later = this.waiting.findIndex((other) => other.turn > turn);
      this.waiting.splice(later < 0 ? this.waiting.length : later, 0, { turn, go });
    });
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next.go();
      else this.free++;
    }
  }
}

interface Voice {
  provider: "openai" | "elevenlabs";
  model: string;
  slots: Slots;
  url: string;
  request(text: string, before: string): { headers: Record<string, string>; body: object };
}

const VOICES: Record<"standard" | "premium", Voice> = {
  standard: {
    provider: "openai",
    model: "tts-1-hd",
    slots: new Slots(6),
    url: "https://api.openai.com/v1/audio/speech",
    request: (input) => ({
      headers: { Authorization: `Bearer ${OPENAI_API_KEY.value()}` },
      body: { model: "tts-1-hd", voice: "nova", input, response_format: "mp3" },
    }),
  },
  premium: {
    provider: "elevenlabs",
    model: "eleven_multilingual_v2",
    // ElevenLabs' cheapest paid plan allows three at once and refuses the rest.
    slots: new Slots(3),
    // "Jessica - Playful, Bright, Warm", the Voice Library version saved to our ElevenLabs account.
    // Don't use the preset of the same name (cgSgspJ2msm6clMCkdW9): ElevenLabs removes its preset
    // voices on December 31, 2026. Swap the id to change voices.
    url: "https://api.elevenlabs.io/v1/text-to-speech/r1KmysJdVYZjJCm4mL3b",
    // The text before this one keeps the tone of voice even from chapter to chapter.
    request: (text, before) => ({
      headers: { "xi-api-key": ELEVENLABS_API_KEY.value(), Accept: "audio/mpeg" },
      body: { text, model_id: "eleven_multilingual_v2", ...(before ? { previous_text: before } : {}) },
    }),
  },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One recording of one text. Tries again when the provider is busy. */
async function speak(voice: Voice, text: string, before: string, turn: number): Promise<{ mp3: Buffer; credits: number }> {
  const { host, pathname } = new URL(voice.url);
  const attempt = () => inSpan(`POST ${host}`, "tts", async (span) => {
    const { headers, body } = voice.request(text, before);
    const res = await fetch(voice.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
    });
    span.setAttribute(A.HTTP_STATUS, res.status);
    if (!res.ok) {
      const reason = (await res.text()).replace(/\s+/g, " ").slice(0, 160);
      throw Object.assign(new Error(`${host} answered ${res.status}: ${reason}`), { status: res.status, code: String(res.status) });
    }
    return { mp3: Buffer.from(await res.arrayBuffer()), credits: Number(res.headers.get("character-cost")) || 0 };
  }, {
    kind: SpanKind.CLIENT,
    attributes: { [A.HTTP_METHOD]: "POST", [A.SERVER_ADDRESS]: host, [A.URL_PATH]: pathname, "wg.tts.characters": text.length },
  });

  return voice.slots.run(turn, async () => {
    for (let n = 1; ; n++) {
      try {
        return await attempt();
      } catch (err) {
        const status = (err as { status?: number }).status;
        const worthRetrying = status === undefined || status === 429 || status >= 500;
        if (!worthRetrying || n === MAX_ATTEMPTS) throw err;
        await sleep(700 * n);
      }
    }
  });
}

// ---- Storage -------------------------------------------------------------------------------------

/** Stores a recording and returns its public address. The name comes from the words, so an address never changes content. */
async function store(name: string, mp3: Buffer): Promise<string> {
  const { getStorage } = await import("firebase-admin/storage"); // loaded when first needed: it is big
  const bucket = getStorage().bucket();
  const save = () => inSpan("storage.upload audio", "storage", async (span) => {
    span.setAttribute("wg.bytes", mp3.length);
    await bucket.file(name).save(mp3, {
      contentType: "audio/mpeg",
      resumable: false,
      public: true,
      metadata: { cacheControl: "public, max-age=31536000, immutable" },
    });
  }, { kind: SpanKind.CLIENT, attributes: { [A.SERVER_ADDRESS]: "storage.googleapis.com" } });

  const first = save();
  const problem = await Promise.race([first.then(() => null, String), sleep(SAVING_IS_SLOW_MS).then(() => "slow")]);
  if (problem) {
    logger.warn("saving a recording a second time", { problem, bytes: mp3.length });
    // Both tries write the same bytes, so whichever is done first counts.
    const second = save();
    await Promise.any([first, second]).catch(() => second);
  }
  return `https://storage.googleapis.com/${bucket.name}/${name}`;
}

const nameFor = (...texts: string[]) => createHash("sha1").update(texts.join("\n")).digest("hex").slice(0, 12);

// ---- The narrator --------------------------------------------------------------------------------

interface Piece {
  /** Null for the second part of a chapter. */
  title: string | null;
  text: string;
  /** Null when it couldn't be spoken. */
  mp3: Promise<Buffer | null>;
}

/** One recording of these pieces, with a short pause before each chapter. */
const join = (pieces: Piece[], recordings: Buffer[]) =>
  joinMp3(recordings.map((mp3, i) => ({ mp3, pauseMs: pieces[i].title ? CHAPTER_PAUSE_MS : 0 })));

/** Narrates one guide. Call `follow` as the text grows and `announce` once, then `finish` (or `abandon`) once. */
export class Narrator {
  private readonly voice: Voice;
  private span: Span | null = null;
  private pieces: Piece[] = [];
  private openings: Promise<Opening | null>[] = [];
  private announcements: Narration["announcements"] = {};
  private announced: Promise<unknown> = Promise.resolve();
  private over = false;
  /** How many pieces the longest opening holds that still helps anyone. */
  private longest = OPENINGS;
  /** How many sections have been handled in full, and how many of them are chapters. */
  private handled = 0;
  private chapters = 0;
  /** The length of the current chapter's first part, once that has been spoken. */
  private firstPart = 0;
  private pronunciations: Pronunciation[] = [];
  private started: Promise<unknown>[] = [];
  private asked = 0;
  private billed = { characters: 0, credits: 0, requests: 0 };

  constructor(
    private readonly placeId: string,
    tier: "standard" | "premium",
    private readonly usage: UsageContext,
    private readonly onOpening?: (opening: Opening) => void
  ) {
    this.voice = VOICES[tier];
  }

  /** Speaks whatever has been finished since the last call. */
  follow(sections: Section[]): void {
    for (; this.handled < sections.length; this.handled++) {
      const section = sections[this.handled];
      if (section.label === "say" && section.done) this.pronunciations.push(...toPronunciations(section));
      const chapter = toChapter(section);
      if (chapter && this.chapters < (section.done ? 1 : IN_TWO_PARTS) && !this.firstPart) {
        this.firstPart = openingLength(chapter.spoken, OPENING_CHARACTERS, section.done);
        this.add(chapter.title, chapter.spoken.slice(0, this.firstPart));
      }
      if (!section.done) return;
      if (!chapter) continue;
      this.add(this.firstPart ? null : chapter.title, chapter.spoken.slice(this.firstPart).trim());
      this.firstPart = 0;
      this.chapters++;
    }
  }

  private add(title: string | null, written: string): void {
    const text = forVoice(written, this.pronunciations);
    if (!text) return;
    this.asked += text.length;
    if (this.asked > MAX_CHARACTERS) {
      logger.warn("guide too long; a chapter won't be spoken", { placeId: this.placeId, asked: this.asked });
      return;
    }
    const before = this.pieces[this.pieces.length - 1]?.text.slice(-300) ?? "";
    const turn = Math.min(this.pieces.length, OPENINGS); // what an opening holds goes first, and the rest in the order it was asked for
    this.inStep(() => {
      const mp3 = this.record(text, before, turn);
      this.pieces.push({ title, text, mp3 });
      this.started.push(mp3);
      if (this.pieces.length > this.longest) return;
      const opening = this.storeOpening([...this.pieces], this.openings[this.openings.length - 1]);
      this.openings.push(opening);
      this.started.push(opening);
    });
  }

  /** Does its work inside the narration's step in the trace, which begins with the first text. */
  private inStep(work: () => void): void {
    this.span ??= startSpan(`text_to_speech ${this.voice.model}`, "tts", {
      attributes: {
        [A.GEN_AI_OPERATION]: "text_to_speech",
        [A.GEN_AI_PROVIDER]: this.voice.provider,
        [A.GEN_AI_REQUEST_MODEL]: this.voice.model,
      },
    });
    within(this.span, work);
  }

  /** Has a text spoken and counts what it cost. Null when it can't be spoken. */
  private async record(text: string, before: string, turn: number): Promise<Buffer | null> {
    try {
      const made = await speak(this.voice, text, before, turn);
      this.billed.characters += text.length;
      this.billed.credits += made.credits;
      this.billed.requests += 1;
      return made.mp3;
    } catch (err) {
      logger.warn("a text could not be spoken", { placeId: this.placeId, err: String(err) });
      return null;
    }
  }

  /**
   * Records the lines that point the place out. Nobody is waiting for them, so only a few are made at
   * once, and the voice stays free for someone else's opening.
   */
  announce(lines: Announcements): void {
    const turns = new Slots(3);
    this.inStep(() => {
      const which = Object.keys(lines) as (keyof Announcements)[];
      this.announced = Promise.all(which.map((line) => turns.run(0, () => this.recordLine(line, lines[line]))));
      this.started.push(this.announced);
    });
  }

  private async recordLine(line: keyof Announcements, text: string): Promise<void> {
    const spoken = forVoice(text, this.pronunciations);
    const mp3 = this.over ? null : await this.record(spoken, "", OPENINGS);
    if (!mp3) return;
    try {
      const audio_url = await store(`audio/${this.placeId}/${nameFor(this.voice.model, spoken)}-${line}.mp3`, mp3);
      this.announcements[line] = { text, audio_url };
    } catch (err) {
      logger.warn("a line could not be stored", { placeId: this.placeId, err: String(err) });
    }
  }

  /** Stores the first pieces, so they can be heard before the rest is there. `shorter` is the opening before this one. */
  private async storeOpening(pieces: Piece[], shorter?: Promise<Opening | null>): Promise<Opening | null> {
    try {
      const recordings = await Promise.all(pieces.map((p) => p.mp3));
      if (!recordings.every((mp3) => mp3 !== null)) return null;
      if ((shorter && !(await shorter)) || this.over || pieces.length > this.longest) return null;
      const { file, ms } = join(pieces, recordings);
      const name = `audio/${this.placeId}/${nameFor(this.voice.model, ...pieces.map((p) => p.text))}-intro.mp3`;
      const opening = { audio_intro_url: await store(name, file), audio_intro_ms: ms };
      this.onOpening?.(opening);
      return opening;
    } catch (err) {
      logger.warn("the opening could not be stored", { placeId: this.placeId, err: String(err) });
      return null;
    }
  }

  /** Waits for every chapter and stores the whole narration. Null when there is none. `cameAtOnce` is for a text written ahead. */
  async finish(cameAtOnce = false): Promise<Narration | null> {
    if (cameAtOnce) this.longest = 2; // the voice needs less time for all of it than the intro takes to be heard
    if (!this.span) return null;
    try {
      return await within(this.span, async () => {
        // Without its first sentences neither a chapter nor the narration makes sense. One chapter less still does.
        const recordings = (await Promise.all(this.pieces.map((p) => p.mp3)))
          .map((mp3, i, all) => (this.pieces[i].title || all[i - 1] ? mp3 : null));
        if (!recordings[0]) throw new Error("the opening could not be spoken");
        const made = this.pieces.filter((_, i) => recordings[i]);
        const whole = join(made, recordings.filter((mp3) => mp3 !== null));
        const name = `audio/${this.placeId}/${nameFor(this.voice.model, ...made.map((p) => p.text))}.mp3`;
        const [audio_url, opening] = await Promise.all([store(name, whole.file), this.openings[0], this.announced]);
        logger.info("stored narration", { placeId: this.placeId, chapters: made.length, bytes: whole.file.length });
        return {
          audio_url,
          audio_intro_url: opening?.audio_intro_url ?? audio_url,
          audio_intro_ms: opening?.audio_intro_ms ?? whole.ms,
          audio_chapters: made.flatMap((p, i) => (p.title ? [{ title: p.title, ms: whole.startsMs[i] }] : [])),
          announcements: this.announcements,
        };
      });
    } catch (err) {
      // Not fatal: the app falls back to the phone's voice. Still a failed step in the trace.
      logger.warn("narration failed", { placeId: this.placeId, err: String(err) });
      markError(this.span, err, "no_audio");
      return null;
    } finally {
      await this.abandon();
    }
  }

  /** Ends the narration and logs what it cost. On its own, it is for a guide that couldn't be finished. */
  async abandon(): Promise<void> {
    this.over = true; // lines and openings that are still waiting for their turn aren't needed anymore
    await Promise.all(this.started);
    if (!this.span) return;
    this.span.setAttribute("wg.tts.characters", this.billed.characters);
    this.span.setAttribute("wg.tts.chunks", this.billed.requests);
    // What ElevenLabs says it really charged. Its plans don't all charge one credit per character.
    if (this.billed.credits) this.span.setAttribute("wg.tts.credits", this.billed.credits);
    this.span.end();
    this.span = null;
    this.usage.narrated = { characters: this.billed.characters, credits: this.billed.credits };
    if (this.billed.requests) {
      recordUsage(this.usage, {
        provider: this.voice.provider,
        model: this.voice.model,
        operation: "tts",
        characters: this.billed.characters,
        requests: this.billed.requests,
      });
    }
  }
}
