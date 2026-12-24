// Tests for joining MP3 files. The files here are made of silent frames, built by hand, so every
// frame and every millisecond can be counted.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { joinMp3, readMp3 } from "./mp3";

/** A 128 kbps, 44.1 kHz, mono frame: 417 bytes (418 with a padding byte), 26.12 ms. */
function frame(fill = 0, padding = false): Buffer {
  const f = Buffer.alloc(padding ? 418 : 417, fill);
  f.set([0xff, 0xfb, padding ? 0x92 : 0x90, 0xc0]);
  return f;
}
const FRAME_MS = (1152 / 44_100) * 1000;

const id3 = (size: number) => Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, size >> 7, size & 127]), Buffer.alloc(size, 0xff)]);

/** The information frame an encoder puts first. It holds no sound. */
function info(name: string): Buffer {
  const f = frame();
  f.write(name, 4 + 17, "latin1");
  return f;
}

test("reads the frames and leaves tags and information frames out", () => {
  const file = Buffer.concat([id3(200), info("Info"), frame(1), frame(2, true), frame(3)]);
  const { frames, ms, format } = readMp3(file);
  assert.deepEqual(frames.map((f) => f[100]), [1, 2, 3]);
  assert.deepEqual(frames.map((f) => f.length), [417, 418, 417]);
  assert.equal(ms, 3 * FRAME_MS);
  assert.deepEqual(format, { mpeg1: true, sampleRate: 44_100, mono: true });
});

test("a frame cut off at the end is dropped, and a file without sound is refused", () => {
  assert.equal(readMp3(Buffer.concat([frame(1), frame(2).subarray(0, 200)])).frames.length, 1);
  assert.throws(() => readMp3(Buffer.from("<html>busy</html>")), /not an MP3/);
  assert.throws(() => readMp3(info("Xing")), /not an MP3/);
});

test("joins files with a pause in between and says where each one starts", () => {
  const one = Buffer.concat([id3(30), info("Info"), ...Array(10).fill(frame(1))]);
  const two = Buffer.concat([info("Info"), ...Array(5).fill(frame(2))]);
  const joined = joinMp3([{ mp3: one, pauseMs: 400 }, { mp3: two, pauseMs: 400 }, { mp3: two, pauseMs: 0 }]);
  const pause = Math.round(400 / FRAME_MS); // 15 frames
  const { frames, ms } = readMp3(joined.file);
  assert.equal(frames.length, 10 + pause + 5 + 5);
  assert.equal(joined.ms, Math.round(ms));
  assert.deepEqual(joined.startsMs, [0, Math.round((10 + pause) * FRAME_MS), Math.round((15 + pause) * FRAME_MS)]);
  assert.deepEqual([...frames[10].subarray(4)], Array(413).fill(0)); // silence, not a repeat of the sound
});

test("one information frame describes the whole file", () => {
  const joined = joinMp3([{ mp3: Buffer.concat(Array(200).fill(frame(1))), pauseMs: 0 }]).file;
  const at = 4 + 17;
  assert.equal(joined.toString("latin1", at, at + 4), "Info");
  assert.equal(joined.readUInt32BE(at + 8), 200); // frames
  assert.equal(joined.readUInt32BE(at + 12), joined.length); // bytes
  const table = [...joined.subarray(at + 16, at + 116)];
  assert.ok(Math.abs(table[50] - 128) <= 1); // half of the time is half of the bytes
  assert.deepEqual(table, [...table].sort((a, b) => a - b));
});

test("recordings that can't be one file are refused", () => {
  const other = Buffer.alloc(384);
  other.set([0xff, 0xfb, 0x94, 0xc0]); // 48 kHz
  assert.throws(() => joinMp3([{ mp3: frame(), pauseMs: 0 }, { mp3: other, pauseMs: 0 }]), /different formats/);
});
