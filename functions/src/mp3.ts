// Joins several MP3 files into one that plays as a single recording.
//
// Narration is made one chapter at a time, so the first can be heard while the others are still
// being spoken. Pasting the files together would nearly work, but each carries a tag and an
// information frame that says how long IT is, and players believe the first one they find. So the
// extras are dropped, a short silence goes between the chapters, and one new information frame
// describes the whole. No sound is decoded or changed.

/** What must be equal for two recordings to be joined: version, sample rate, mono or stereo. */
interface Format {
  mpeg1: boolean;
  sampleRate: number;
  mono: boolean;
}

export interface Recording {
  format: Format;
  /** One entry per frame, in order, without tags or information frames. */
  frames: Buffer[];
  ms: number;
}

const BITRATES = {
  mpeg1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  mpeg2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES: Record<number, number[]> = {
  3: [44_100, 48_000, 32_000], // MPEG 1
  2: [22_050, 24_000, 16_000], // MPEG 2
  0: [11_025, 12_000, 8_000], // MPEG 2.5
};

/** Reads the 4-byte header of a Layer III frame, or null if these bytes aren't one. */
function readHeader(b: Buffer, at: number): (Format & { length: number }) | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return null;
  const version = (b[at + 1] >> 3) & 3;
  const layer3 = ((b[at + 1] >> 1) & 3) === 1;
  const sampleRate = SAMPLE_RATES[version]?.[(b[at + 2] >> 2) & 3];
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? BITRATES.mpeg1 : BITRATES.mpeg2)[b[at + 2] >> 4];
  if (!layer3 || !sampleRate || !kbps) return null;
  const padding = (b[at + 2] >> 1) & 1;
  const length = Math.floor(((mpeg1 ? 144 : 72) * kbps * 1000) / sampleRate) + padding;
  return { mpeg1, sampleRate, mono: b[at + 3] >> 6 === 3, length };
}

/** Where a frame's sound data begins: after the header and the side information. */
const sideInfoEnd = (f: Format) => 4 + (f.mpeg1 ? (f.mono ? 17 : 32) : f.mono ? 9 : 17);
const samplesPerFrame = (f: Format) => (f.mpeg1 ? 1152 : 576);
const msPerFrame = (f: Format) => (samplesPerFrame(f) / f.sampleRate) * 1000;

/** The size of an ID3v2 tag at `at`, or 0. */
function tagLength(b: Buffer, at: number): number {
  if (b.toString("latin1", at, at + 3) !== "ID3" || at + 10 > b.length) return 0;
  const size = ((b[at + 6] & 127) << 21) | ((b[at + 7] & 127) << 14) | ((b[at + 8] & 127) << 7) | (b[at + 9] & 127);
  return 10 + size + (b[at + 5] & 0x10 ? 10 : 0);
}

/** Splits an MP3 file into its sound frames. Throws if there is no sound in it. */
export function readMp3(file: Buffer): Recording {
  const frames: Buffer[] = [];
  let format: Format | null = null;
  let at = 0;
  while (at < file.length) {
    const tag = tagLength(file, at);
    if (tag) { at += tag; continue; }
    const header = readHeader(file, at);
    if (!header) { at += 1; continue; } // not a frame: skip ahead to the next one
    const frame = file.subarray(at, at + header.length);
    if (frame.length < header.length) break; // cut off at the end of the file
    at += header.length;
    if (!format) {
      format = { mpeg1: header.mpeg1, sampleRate: header.sampleRate, mono: header.mono };
      const name = frame.toString("latin1", sideInfoEnd(format), sideInfoEnd(format) + 4);
      if (name === "Xing" || name === "Info" || frame.toString("latin1", 36, 40) === "VBRI") continue;
    }
    frames.push(frame);
  }
  if (!format || !frames.length) throw new Error("not an MP3 file");
  return { format, frames, ms: frames.length * msPerFrame(format) };
}

/** A frame with the same header as `like` and nothing to play. */
function silentFrame(like: Buffer): Buffer {
  const header = Buffer.from(like.subarray(0, 4));
  header[1] |= 1; // no checksum after the header
  header[2] &= ~2; // no padding byte
  const frame = Buffer.alloc(readHeader(header, 0)!.length);
  header.copy(frame);
  return frame;
}

/** The first frame of the joined file: how many frames and bytes follow, and where each percent starts. */
function infoFrame(format: Format, frames: Buffer[]): Buffer {
  const at = sideInfoEnd(format);
  const biggest = frames.reduce((a, b) => (b.length > a.length ? b : a));
  const info = silentFrame(biggest);
  if (info.length < at + 116) throw new Error("frames too small for an information frame");
  const bytes = frames.reduce((n, f) => n + f.length, info.length);
  const steady = frames.every((f) => Math.abs(f.length - frames[0].length) <= 1);
  info.write(steady ? "Info" : "Xing", at, "latin1");
  info.writeUInt32BE(0b0111, at + 4); // it has the frame count, the byte count and the table
  info.writeUInt32BE(frames.length, at + 8);
  info.writeUInt32BE(bytes, at + 12);
  let position = info.length;
  let next = 0;
  for (let percent = 0; percent < 100; percent++) {
    const target = Math.floor((percent / 100) * frames.length);
    while (next < target) position += frames[next++].length;
    info[at + 16 + percent] = Math.min(255, Math.floor((position / bytes) * 256));
  }
  return info;
}

/**
 * Joins MP3 files, each after `pauseMs` of silence (none before the first). `startsMs` says where
 * each one begins in the result. Throws if the files don't share a format, which one voice from one
 * provider always does.
 */
export function joinMp3(parts: { mp3: Buffer; pauseMs: number }[]): { file: Buffer; ms: number; startsMs: number[] } {
  const recordings = parts.map((p) => readMp3(p.mp3));
  const { format } = recordings[0];
  const same = (f: Format) => f.mpeg1 === format.mpeg1 && f.sampleRate === format.sampleRate && f.mono === format.mono;
  if (!recordings.every((r) => same(r.format))) throw new Error("recordings have different formats");

  const silence = silentFrame(recordings[0].frames[0]);
  const frames: Buffer[] = [];
  const startsMs: number[] = [];
  recordings.forEach((recording, i) => {
    const pause = i ? Math.round(parts[i].pauseMs / msPerFrame(format)) : 0;
    for (let n = 0; n < pause; n++) frames.push(silence);
    startsMs.push(Math.round(frames.length * msPerFrame(format)));
    for (const frame of recording.frames) frames.push(frame);
  });
  return {
    file: Buffer.concat([infoFrame(format, frames), ...frames]),
    ms: Math.round(frames.length * msPerFrame(format)),
    startsMs,
  };
}
