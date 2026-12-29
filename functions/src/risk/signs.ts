// What the risk score (score.ts) goes by: how each account asks for guides and trip plans.
//
// gate.ts hands every such request over once it's clear whether it was let in. They are added up in one document
// per account, risk/{uid}. That happens next to the request, which doesn't wait for it, and nothing here can
// refuse one. If the server stops too early, a request is missing here, and that's all.
//
// Privacy: no place, and no network address. Only for an account that was made on the same day, there is a
// stand-in for the network it came from, so that the new accounts of one network can be counted. That goes four
// weeks after the account was made at the latest, and the rest four weeks after the last request, or with the
// account. Other calls from the app, which say where someone is, only count as "the app is there".

import { createHash, createHmac } from "crypto";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { addressOf, networkOf } from "../limits";
import { callsRef, userRef } from "../metering";
import { ANTHROPIC_API_KEY } from "../secrets";
import { dateOf } from "../tokens";
import { untraced } from "../tracing";
import { track } from "../usage";
import { isDataCenter } from "./dataCenters";

export const RISK_COLLECTION = "risk";
export const riskRef = (uid: string) => getFirestore().collection(RISK_COLLECTION).doc(uid);

const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** Firestore can take a day or two to delete something, and the privacy policy promises 30 days for the network. */
const KEEP_DAYS = 28;
/** What someone did, and where from, counts for a week. */
export const COUNTS_FOR_DAYS = 7;
/** So many pauses between requests are compared. */
const PAUSES = 12;
/** More new guides than that in an hour make no difference. */
const MOST_NEW = 60;
/** After this, someone's requests are collected and written together, so that a flood doesn't become a flood of writes. */
const PAUSE_MS = 10_000;

/** What someone asked for on one day, in UTC. */
export interface Day {
  /** Guides and trip plans, also the ones that were refused. */
  asked: number;
  /** How many of them came with Apple's proof that they are from the real app (App Check)... */
  proven: number;
  /** ... from a data center... */
  hosted: number;
  /** ... and were refused because they came too fast. */
  rushed: number;
  /** The most new guides within an hour. */
  burst: number;
  /** How many percent of the pauses between requests were the same, at the most. */
  even: number;
  /** In which hours of the day they asked for something. */
  hours: number[];
  /** Stand-ins for the copies of the app that the proof was for. */
  copies: string[];
  /** The app also asked for something by itself, such as the places on the map. */
  hasOwnCalls: boolean;
}

export interface Signs {
  days: Record<string, Day>;
  /** The dates on which they reached a daily limit, in their own time zone, like the limits. */
  limitDays: string[];
  /** When the last requests came in... */
  lately: number[];
  /** ... and those for a new guide, within an hour. */
  newLately: number[];
  /** A stand-in for the network the account was made on. */
  network: string | null;
  seenAt: Timestamp;
  expiresAt: Timestamp;
}

/** One request, as gate.ts knows it. */
export interface Asked {
  at: number;
  /** The date where they are. */
  localDay: string;
  /** For a guide that nobody had opened before. */
  isNew: boolean;
  /** Why it was refused, if it was. */
  refused: string | null;
  /** The App Check token, if it's a valid one. */
  proof: string | null;
  /** The header with the address that it came from. */
  forwardedFor: string | undefined;
}

type Note = Pick<Asked, "at" | "localDay" | "isNew" | "refused"> & { copy: string | null; isHosted: boolean; network: string | null };

const short = (digest: Buffer) => digest.toString("base64url").slice(0, 22);

/**
 * What is kept of a request. A network's stand-in is another one every day, and nobody can work out the address
 * without our key. Any secret that isn't in the database would do for that, and this one is there already.
 */
function noteOf({ proof, forwardedFor, ...rest }: Asked): Note {
  const [address, network] = [addressOf(forwardedFor), networkOf(forwardedFor)];
  return {
    ...rest,
    copy: proof && short(createHash("sha256").update(proof).digest()),
    isHosted: address !== null && isDataCenter(address),
    network: network && short(createHmac("sha256", ANTHROPIC_API_KEY.value()).update(`${dateOf(rest.at)} ${network}`).digest()),
  };
}

/** How many percent of the pauses between these times are the same, give or take a tenth. 0 if there are too few to tell. */
export function evenness(times: readonly number[]): number {
  const pauses = times.slice(1).map((at, i) => at - times[i]);
  const middle = [...pauses].sort((a, b) => a - b)[Math.floor(pauses.length / 2)];
  if (pauses.length < PAUSES || middle < 1_000) return 0;
  return Math.round((100 * pauses.filter((pause) => Math.abs(pause - middle) <= middle / 10).length) / pauses.length);
}

const LIMIT_REACHED = new Set<string | null>(["daily_cap_reached", "daily_chat_cap_reached"]);
const withNew = <T>(list: readonly T[], item: T) => (list.includes(item) ? [...list] : [...list, item]);

/** Someone's signs after these requests, of which there is at least one. Pure; tested. */
export function addNotes(
  saved: Partial<Signs>, notes: readonly Note[], { madeAt, hasOwnCalls }: { madeAt: number | null; hasOwnCalls: boolean }
): Signs {
  const now = notes[notes.length - 1].at;
  const oldest = dateOf(now - KEEP_DAYS * DAY_MS);
  const days = Object.fromEntries(Object.entries(saved.days ?? {}).filter(([date]) => date > oldest));
  let { lately = [], newLately = [], limitDays = [], network = null } = saved;

  for (const note of notes) {
    lately = [...lately, note.at].sort((a, b) => a - b).slice(-PAUSES - 1);
    if (note.isNew) newLately = [...newLately.filter((at) => at > note.at - HOUR_MS), note.at].slice(-MOST_NEW);
    if (LIMIT_REACHED.has(note.refused)) limitDays = withNew(limitDays, note.localDay);
    const day = days[dateOf(note.at)] ??
      { asked: 0, proven: 0, hosted: 0, rushed: 0, burst: 0, even: 0, hours: [], copies: [], hasOwnCalls: false };
    days[dateOf(note.at)] = {
      asked: day.asked + 1,
      proven: day.proven + Number(note.copy !== null),
      hosted: day.hosted + Number(note.isHosted),
      rushed: day.rushed + Number(note.refused === "rate_limited"),
      burst: Math.max(day.burst, note.isNew ? newLately.length : 0),
      even: Math.max(day.even, evenness(lately)),
      hours: withNew(day.hours, new Date(note.at).getUTCHours()),
      copies: note.copy ? withNew(day.copies, note.copy) : day.copies,
      hasOwnCalls: day.hasOwnCalls || hasOwnCalls,
    };
  }

  if (madeAt === null || now - madeAt > COUNTS_FOR_DAYS * DAY_MS) network = null;
  else if (dateOf(madeAt) === dateOf(notes[0].at)) network ??= notes[0].network;
  return {
    days, lately, newLately, network,
    limitDays: limitDays.filter((date) => date > oldest).sort(),
    seenAt: Timestamp.fromMillis(now),
    expiresAt: Timestamp.fromMillis((network ? madeAt! : now) + KEEP_DAYS * DAY_MS),
  };
}

/**
 * Never rejects. It isn't a transaction, because nobody waits for this and the server can be frozen halfway. What a
 * transaction has read would stay locked then, and the person's next request would wait for a minute if it reached
 * another server. So when somebody else has written in between, this starts over.
 */
async function save(uid: string, notes: readonly Note[]): Promise<void> {
  if (!notes.length) return;
  const add = async () => {
    const [user, calls, saved] = await getFirestore().getAll(userRef(uid), callsRef(uid), riskRef(uid));
    if (!user.exists) return; // the account has just been deleted
    const yesterday = dateOf(notes[0].at - DAY_MS); // the app can stay open past midnight
    const hasOwnCalls = Object.keys(calls.data() ?? {}).some((date) => date >= yesterday);
    const madeAt: Timestamp | undefined = user.get("createdAt");
    const signs = addNotes(saved.data() ?? {}, notes, { madeAt: madeAt?.toMillis() ?? null, hasOwnCalls });
    if (saved.exists) await saved.ref.update({ ...signs }, { lastUpdateTime: saved.updateTime });
    // The update here changes nothing. It fails when the account has been deleted since, and then neither is written.
    else await getFirestore().batch().create(saved.ref, signs).update(user.ref, { createdAt: madeAt ?? FieldValue.delete() }).commit();
  };
  await untraced(() => add().catch(add).catch(add))
    .catch((err) => logger.error("signs for the risk score not saved", { uid, err: String(err) }));
}

/** What came in from someone within PAUSE_MS after their last write. */
const waiting = new Map<string, Note[]>();

function write(uid: string, notes: readonly Note[]): Promise<void> {
  const more: Note[] = [];
  waiting.set(uid, more);
  setTimeout(() => {
    waiting.delete(uid);
    if (more.length) void write(uid, more);
  }, PAUSE_MS).unref();
  return track(save(uid, notes));
}

/** Takes note of a request. Resolves when that's saved, or has to wait for the end of a pause. Never rejects. */
export async function noteRequest(uid: string, asked: Asked): Promise<void> {
  const more = waiting.get(uid);
  if (more) more.push(noteOf(asked));
  else await write(uid, [noteOf(asked)]);
}

/** Saves what still has to wait. */
export async function notesSaved(): Promise<void> {
  await Promise.all([...waiting].map(([uid, more]) => save(uid, more.splice(0))));
}
