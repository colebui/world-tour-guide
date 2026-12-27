// Several people can read a guide while it's being written. Two friends open the same new place together, or a phone
// loses its connection and asks again. The first request has the guide written (guide.ts). The ones that come meanwhile
// read along: they get what's there so far, and then each part when it's ready. So no guide is written and paid for twice.
//
// A server only knows about the guides that it's writing itself. When two servers write one at the same moment, both
// cost money, and the one that is ready last is kept.

import type { Guide } from "./writeGuide";

/** What someone gets while a guide is being written. guide.ts lists them. */
export interface GuideEvent {
  type: "photos" | "partial" | "audio" | "complete";
  [field: string]: unknown;
}

/** Someone's reply (eventStream.ts). */
export interface Reader {
  begin(): void;
  send(event: GuideEvent): void;
}

/**
 * Nobody joins a guide whose text had nothing new for this long. Claude can think for half a minute before it goes on. But
 * once everyone who was reading is gone, Google may freeze the server, and the connection to Claude can die meanwhile.
 */
const SILENT_MS = 60_000;

/** The guides that this server is writing, by place. */
const underWay = new Map<string, Writing>();

/**
 * The guide that this server is writing about a place, for someone who asks for it now. If the place has a saved one,
 * that's the better answer, unless it's this very guide and only its recording is missing.
 */
export function beingWritten(placeId: string, isSaved: boolean): Writing | undefined {
  const writing = underWay.get(placeId);
  if (!writing || writing.isSilent || (isSaved && !writing.hasAllText)) return undefined;
  return writing;
}

/** A guide that is being written, and everyone who reads it meanwhile. */
export class Writing {
  /** What comes of it. */
  readonly guide: Promise<Guide>;
  /**
   * Whether others may read along. That is known once Google has answered, after a moment. It's false when nothing gets
   * written, because there's no such place for example, and for a guide that is only for the one who asked.
   */
  readonly isForAll: Promise<boolean>;
  /** The replies have begun, and there is something to read soon. */
  hasBegun = false;
  private decide!: (isForAll: boolean) => void;
  /** The latest event of each kind. */
  private readonly soFar = new Map<GuideEvent["type"], GuideEvent>();
  private readonly readers = new Set<Reader>();
  private toldAt = Date.now();
  private isOver = false;

  /** `write` starts at once, and says here what it has. From now on, others can find this guide. */
  constructor(private readonly placeId: string, write: (writing: Writing) => Promise<Guide>) {
    this.isForAll = new Promise((resolve) => { this.decide = resolve; });
    underWay.set(placeId, this);
    this.guide = write(this).finally(() => {
      this.isOver = true;
      this.hide();
    });
  }

  get isSilent(): boolean {
    return Date.now() - this.toldAt > SILENT_MS;
  }

  get hasAllText(): boolean {
    return this.soFar.get("complete")?.type === "complete";
  }

  /** The first words come soon. A guide that isn't `isForAll` can't be found by others anymore. */
  begin(isForAll: boolean): void {
    this.hasBegun = true;
    this.readers.forEach((reader) => reader.begin());
    if (isForAll) this.decide(true);
    else this.hide();
  }

  /** Everyone who reads gets this, and those who join later too. */
  tell(event: GuideEvent): void {
    if (this.isOver) return; // when a guide has failed, its photos can still come, and that would be after the error
    if (event.content) this.toldAt = Date.now(); // photos and recordings can still come when Claude is gone
    this.soFar.set(event.type === "partial" ? "complete" : event.type, event); // all of the text takes the place of a part
    this.readers.forEach((reader) => reader.send(event));
  }

  /** Sends what's there so far, and from now on everything new. */
  join(reader: Reader): void {
    if (this.hasBegun) reader.begin();
    this.soFar.forEach((event) => reader.send(event));
    this.readers.add(reader);
  }

  /** Nobody else can find it from now on. */
  hide(): void {
    this.decide(false); // no effect if it's known already that others may read along
    if (underWay.get(this.placeId) === this) underWay.delete(this.placeId); // it isn't once another one has started there
  }
}
