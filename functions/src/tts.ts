// Text-to-speech: narrate the WHOLE guide and cache the MP3 in Firebase Storage.
//   standard tier -> OpenAI TTS (tts-1-hd, "nova")
//   premium tier  -> ElevenLabs (more natural)
// Long scripts are chunked (per-request char limits) and the MP3s concatenated.
// Returns a public URL to the stored MP3, or null on failure (app falls back to on-device voice).

import * as logger from "firebase-functions/logger";
import { getStorage } from "firebase-admin/storage";
import OpenAI from "openai";
import { SpanKind } from "@opentelemetry/api";
import { recordUsage, UsageContext } from "./usage";
import { A, activeSpan, inSpan, markError, tracedFetch } from "./tracing";

// "Jessica - Playful, Bright, Warm", the Voice Library version saved to our ElevenLabs account.
// Don't use the preset of the same name (cgSgspJ2msm6clMCkdW9): ElevenLabs removes its preset
// voices on December 31, 2026. Swap the id to change voices.
const ELEVENLABS_VOICE_ID = "r1KmysJdVYZjJCm4mL3b";
const ELEVENLABS_MODEL_ID = "eleven_multilingual_v2";
const OPENAI_TTS_MODEL = "tts-1-hd";
const MAX_CHUNK = 3500; // safely under OpenAI's 4096-char TTS limit

/// Assembles a spoken narration script for the whole guide, in a natural listening order.
export function buildNarrationScript(content: any): string {
  const parts: string[] = [];
  const add = (lead: string, text?: string) => {
    if (text && text.trim()) parts.push(lead ? `${lead} ${text.trim()}` : text.trim());
  };

  add("", content.tour_guide_intro);
  add("A bit of history.", content.history);
  add("Why it matters.", content.significance);

  if (Array.isArray(content.stories)) {
    for (const s of content.stories) {
      if (s?.title || s?.body) parts.push([s.title, s.body].filter(Boolean).join(". "));
    }
  }
  if (Array.isArray(content.fun_facts) && content.fun_facts.length) {
    parts.push("Here are some fun facts. " + content.fun_facts.join(". "));
  }
  if (Array.isArray(content.details)) {
    for (const d of content.details) {
      if (d?.heading || d?.body) parts.push([d.heading, d.body].filter(Boolean).join(". "));
    }
  }
  if (Array.isArray(content.visiting_tips) && content.visiting_tips.length) {
    parts.push("A few tips for visiting. " + content.visiting_tips.join(". "));
  }

  return parts.join("\n\n");
}

export async function generateAndStoreAudio(
  placeId: string,
  script: string,
  tier: "standard" | "premium",
  keys: { openai: string; elevenlabs: string },
  usage?: UsageContext
): Promise<string | null> {
  const model = tier === "premium" ? ELEVENLABS_MODEL_ID : OPENAI_TTS_MODEL;
  return inSpan(`text_to_speech ${model}`, "tts", (span) => narrate(placeId, script, tier, keys, usage).then((r) => {
    span.setAttribute("wg.tts.characters", r.chars);
    span.setAttribute("wg.tts.chunks", r.chunks);
    return r.url;
  }), {
    attributes: {
      [A.GEN_AI_OPERATION]: "text_to_speech",
      [A.GEN_AI_PROVIDER]: tier === "premium" ? "elevenlabs" : "openai",
      [A.GEN_AI_REQUEST_MODEL]: model,
    },
  });
}

async function narrate(
  placeId: string,
  script: string,
  tier: "standard" | "premium",
  keys: { openai: string; elevenlabs: string },
  usage?: UsageContext
): Promise<{ url: string | null; chars: number; chunks: number }> {
  const input = script.trim();
  if (!input) return { url: null, chars: 0, chunks: 0 };

  // Characters successfully sent to the provider (what it bills), logged once in `finally`.
  let billedChars = 0;
  let billedCalls = 0;
  try {
    const chunks = chunkText(input, MAX_CHUNK);
    const buffers: Buffer[] = [];
    for (const chunk of chunks) {
      const mp3 = tier === "premium"
        ? await elevenLabsTTS(chunk, keys.elevenlabs)
        : await openAITTS(chunk, keys.openai);
      if (mp3) {
        buffers.push(mp3);
        billedChars += chunk.length;
        billedCalls += 1;
      }
    }
    if (!buffers.length) {
      markError(activeSpan(), new Error("every TTS chunk failed"), "no_audio");
      return { url: null, chars: billedChars, chunks: chunks.length };
    }
    const audio = Buffer.concat(buffers);

    const bucket = getStorage().bucket();
    const file = bucket.file(`audio/${placeId}.mp3`);
    await inSpan("storage.upload audio", "storage", async (span) => {
      span.setAttribute("wg.bytes", audio.length);
      await file.save(audio, { contentType: "audio/mpeg", resumable: false });
      await file.makePublic();
    }, { kind: SpanKind.CLIENT, attributes: { [A.SERVER_ADDRESS]: "storage.googleapis.com" } });
    logger.info("stored narration", { placeId, chunks: chunks.length, bytes: audio.length });
    return { url: `https://storage.googleapis.com/${bucket.name}/audio/${placeId}.mp3`, chars: billedChars, chunks: chunks.length };
  } catch (e) {
    logger.warn("audio generation failed", e as Error);
    // Not fatal: the app falls back to the on-device voice. Still a failed step in the trace.
    markError(activeSpan(), e);
    return { url: null, chars: billedChars, chunks: 0 };
  } finally {
    if (billedCalls > 0) {
      await recordUsage(usage, {
        provider: tier === "premium" ? "elevenlabs" : "openai",
        model: tier === "premium" ? ELEVENLABS_MODEL_ID : OPENAI_TTS_MODEL,
        operation: "tts",
        characters: billedChars,
        requests: billedCalls,
      });
    }
  }
}

/// Splits text into <=maxLen pieces at sentence/paragraph boundaries.
function chunkText(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const sentences = text.split(/(?<=[.!?])\s+/);
  const chunks: string[] = [];
  let current = "";
  for (const s of sentences) {
    if ((current + " " + s).length > maxLen && current) {
      chunks.push(current.trim());
      current = s;
    } else {
      current += (current ? " " : "") + s;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

async function openAITTS(input: string, apiKey: string): Promise<Buffer> {
  return inSpan("POST api.openai.com", "tts", async (span) => {
    const client = new OpenAI({ apiKey });
    const response = await client.audio.speech.create({ model: OPENAI_TTS_MODEL, voice: "nova", input });
    const buf = Buffer.from(await response.arrayBuffer());
    span.setAttribute(A.HTTP_STATUS, 200);
    return buf;
  }, {
    kind: SpanKind.CLIENT,
    attributes: { [A.HTTP_METHOD]: "POST", [A.SERVER_ADDRESS]: "api.openai.com", [A.URL_PATH]: "/v1/audio/speech", "wg.tts.characters": input.length },
  });
}

async function elevenLabsTTS(input: string, apiKey: string): Promise<Buffer | null> {
  const res = await tracedFetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`,
    {
      method: "POST",
      headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text: input, model_id: ELEVENLABS_MODEL_ID }),
    },
    "tts"
  );
  if (!res.ok) {
    logger.warn("elevenlabs tts failed", { status: res.status });
    return null;
  }
  return Buffer.from(await res.arrayBuffer());
}
