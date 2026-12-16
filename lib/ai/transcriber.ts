import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import OpenAI, { toFile } from "openai";
import { env } from "@/lib/env";
import type { Transcriber, Transcription } from "./types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MODEL = "whisper-large-v3";

/**
 * Groq picks the decoder by file name, and channels label voice notes loosely (Messenger sends MP4 audio, sometimes as
 * video/mp4 or octet-stream). So the name and type come from the file's first bytes; the label is only a fallback.
 */
export function audioFormat(bytes: Uint8Array, mime: string): { ext: string; type: string } {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  const is = (...head: number[]) => head.every((b, i) => bytes[i] === b);
  const m4a = { ext: "m4a", type: "audio/mp4" }, mp3 = { ext: "mp3", type: "audio/mpeg" }, wav = { ext: "wav", type: "audio/wav" };
  const ogg = { ext: "ogg", type: "audio/ogg" }, webm = { ext: "webm", type: "audio/webm" };
  if (ascii(0, 4) === "OggS") return ogg;
  if (ascii(4, 8) === "ftyp") return m4a;
  if (ascii(0, 4) === "RIFF") return wav;
  if (is(0x1a, 0x45, 0xdf, 0xa3)) return webm;
  if (ascii(0, 3) === "ID3") return mp3;
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return (bytes[1]! & 0x06) === 0 ? m4a : mp3; // layer 0 = raw AAC
  return mime.includes("mpeg") ? mp3 : /mp4|m4a|aac/.test(mime) ? m4a : mime.includes("wav") ? wav : mime.includes("webm") ? webm : ogg;
}

/** Bad key, refused file: sending the same audio again cannot help. */
export const isPermanentTranscribeError = (err: unknown) =>
  err instanceof OpenAI.APIError && typeof err.status === "number" && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;

/** For the admin page: whether voice notes can be understood right now, without exposing the key. */
export async function voiceStatus(): Promise<{ ok: boolean; reason?: "mock" | "no_key" | "bad_key" | "unreachable"; error?: string }> {
  if (env.transcriber() === "mock") return { ok: false, reason: "mock" };
  let cfg: ReturnType<typeof env.groq>;
  try { cfg = env.groq(); } catch { return { ok: false, reason: "no_key" }; }
  try {
    const res = await fetch(`${cfg.GROQ_BASE_URL}/models/${MODEL}`, { headers: { Authorization: `Bearer ${cfg.GROQ_API_KEY}` }, signal: AbortSignal.timeout(5000), cache: "no-store" });
    if (res.ok) return { ok: true };
    return { ok: false, reason: res.status === 401 ? "bad_key" : "unreachable", error: `HTTP ${res.status}` };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}

export class GroqTranscriber implements Transcriber {
  private client?: OpenAI;
  constructor(private readonly opts: { maxAttempts?: number; baseDelayMs?: number } = {}) {}

  private conn() {
    if (!this.client) {
      const cfg = env.groq();
      // Retries are handled below so 429s use our own backoff.
      this.client = new OpenAI({ apiKey: cfg.GROQ_API_KEY, baseURL: cfg.GROQ_BASE_URL, maxRetries: 0 });
    }
    return this.client;
  }

  async transcribe(audio: Uint8Array, mime: string): Promise<Transcription> {
    const client = this.conn();
    const { ext, type } = audioFormat(audio, mime);
    const maxAttempts = this.opts.maxAttempts ?? 5;
    const baseDelayMs = this.opts.baseDelayMs ?? 1000;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = (await client.audio.transcriptions.create({
          file: await toFile(Buffer.from(audio), `voice.${ext}`, { type }),
          model: MODEL,
          language: "bn",
          response_format: "verbose_json",
        })) as unknown as { text: string; duration?: number };
        return { text: res.text.trim(), seconds: res.duration ?? 0 };
      } catch (err) {
        if (!(err instanceof OpenAI.APIError) || err.status !== 429 || attempt >= maxAttempts) throw err;
        const retryAfter = Number(err.headers?.get("retry-after"));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : baseDelayMs * 2 ** (attempt - 1));
      }
    }
  }
}

/** Development transcriber: looks the audio's SHA-256 up in samples/voice/manifest.json. */
export class MockTranscriber implements Transcriber {
  async transcribe(audio: Uint8Array): Promise<Transcription> {
    const raw = await readFile(path.resolve("samples/voice/manifest.json"), "utf8").catch(() => "{}");
    const manifest = JSON.parse(raw) as Record<string, Transcription>;
    const hash = createHash("sha256").update(audio).digest("hex");
    return manifest[hash] ?? { text: "", seconds: 1 };
  }
}
