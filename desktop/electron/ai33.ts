/**
 * AI33 speech-to-text: ElevenLabs Scribe behind api.ai33.pro, and the only
 * module that talks to it. Checked against the live API on 2026-10-11:
 *
 *   POST /v1/task/speech-to-text  multipart { file, tag_audio_events }
 *                                 → { success, task_id, ec_remain_credits }
 *   GET  /v1/task/{id}            → { status, error_message,
 *                                     metadata: { json_url, srt_url } }
 *   GET  /v1/credits              → { success, credits }
 *
 * Auth is the `xi-api-key` header. The price is taken when the job is
 * submitted, and a job the account cannot afford is turned away with
 * 400 "Not enough credits" before anything is charged.
 *
 * Nothing in here imports Electron, so it runs under plain Node in the tests.
 */
import { openAsBlob } from "node:fs";
import path from "node:path";
import type { SpeechStage } from "../shared/api.ts";
import { cuesToLines, scribeToLines, type CaptionLine } from "./ytdlp-core.ts";

const BASE = "https://api.ai33.pro";

/** AI33 turns away anything larger. */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const TRANSCRIBE_TIMEOUT_MS = 60 * 60_000;
// The job is already paid for; a dropped connection is no reason to lose it.
const MAX_MISSED_POLLS = 10;

type Reply = { success?: boolean; message?: string; error?: { message?: string } | null };
type Task = {
  status?: string;
  error_message?: string | null;
  metadata?: { json_url?: string | null; srt_url?: string | null; error_message?: string | null } | null;
};

export type Speech = {
  lines: CaptionLine[];
  /** Credits left on the account once this job was paid for. */
  creditsLeft: number | null;
};

async function request(key: string, route: string, init: RequestInit): Promise<Response> {
  // Anything else cannot go in a header, and fetch only says "invalid value".
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("That AI33 API key has characters a key cannot contain.");
  try {
    return await fetch(`${BASE}${route}`, { ...init, headers: { "xi-api-key": key } });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    throw new Error(timedOut ? "AI33 took too long to answer." : "Could not reach AI33. Check your connection.");
  }
}

/** One call; resolves with the parsed body or throws something a person can act on. */
async function call<T>(key: string, route: string, init: RequestInit): Promise<T> {
  const res = await request(key, route, init);
  const body = (await res.json().catch(() => ({}))) as Reply;
  // AI33 answers 401 "Unauthorized or not enough credits" and does not say which.
  if (res.status === 401) {
    throw new Error("AI33 refused the request: the API key is wrong, or the account has no credits left.");
  }
  if (!res.ok || body.success === false) {
    throw new Error(`AI33: ${body.error?.message ?? body.message ?? `HTTP ${res.status}`}`);
  }
  return body as T;
}

export async function credits(key: string): Promise<number> {
  const body = await call<{ credits?: number }>(key, "/v1/credits", { signal: AbortSignal.timeout(20_000) });
  if (typeof body.credits !== "number") throw new Error("AI33 did not report a balance.");
  return body.credits;
}

async function waitForTask(key: string, id: string, pollMs: number): Promise<Task> {
  const deadline = Date.now() + TRANSCRIBE_TIMEOUT_MS;
  let missed = 0;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    let task: Task | null = null;
    try {
      const res = await request(key, `/v1/task/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20_000) });
      // A task that was only just created can 404 for a moment.
      if (res.ok) task = (await res.json()) as Task;
      else if (res.status !== 404) throw new Error(`HTTP ${res.status}`);
      missed = 0;
    } catch {
      missed += 1;
      if (missed >= MAX_MISSED_POLLS) break;
      continue;
    }
    if (task?.status === "done") return task;
    if (task?.status === "failed" || task?.status === "error") {
      const why = task.metadata?.error_message || task.error_message;
      throw new Error(`AI33 could not transcribe this audio${why ? `: ${why}` : "."}`);
    }
  }
  throw new Error("AI33 stopped answering before the transcript was ready. It may still finish; look under Tasks on ai33.pro.");
}

/** The finished files sit on AI33's CDN and need no key, so none is sent. */
async function download(url: string): Promise<string> {
  if (!url.startsWith("https://")) throw new Error("AI33 returned a transcript link that is not https.");
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/**
 * Upload an audio file and wait for its transcript. `onStage` hears about the
 * two phases, so the UI can say more than "working".
 */
export async function transcribe(
  key: string,
  file: string,
  onStage: (stage: SpeechStage) => void,
  pollMs = 3000,
): Promise<Speech> {
  onStage("uploading");
  const form = new FormData();
  // A plain name: the real one is a video title, and not every server copes
  // with those in a multipart header.
  form.append("file", await openAsBlob(file, { type: "audio/mp4" }), `audio${path.extname(file) || ".m4a"}`);
  // Scribe can mark "(laughter)" and the like; a transcript reads better without.
  form.append("tag_audio_events", "false");

  let task: { task_id?: string; ec_remain_credits?: number };
  try {
    task = await call(key, "/v1/task/speech-to-text", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (e) {
    if (!(e instanceof Error) || !/not enough credits/i.test(e.message)) throw e;
    const left = await credits(key).catch(() => null);
    throw new Error(
      `AI33 says the account does not have enough credits for this video${
        left === null ? "." : ` (${left.toLocaleString("en-US")} left).`
      } Top it up on ai33.pro and try again.`,
    );
  }
  if (!task.task_id) throw new Error("AI33 took the upload but did not start a job.");

  onStage("transcribing");
  const { metadata } = await waitForTask(key, task.task_id, pollMs);

  // Word timings make for the better transcript; the SRT is the same speech
  // already cut into subtitle-sized pieces, kept as a fallback.
  let lines: CaptionLine[] = [];
  if (metadata?.json_url) {
    lines = await download(metadata.json_url)
      .then(scribeToLines)
      .catch(() => []);
  }
  if (lines.length === 0 && metadata?.srt_url) {
    lines = await download(metadata.srt_url).then(cuesToLines, () => {
      throw new Error("The transcript is ready, but fetching it from AI33 failed. Find it under Tasks on ai33.pro.");
    });
  }
  if (lines.length === 0) throw new Error("AI33 found no speech in this video.");

  return { lines, creditsLeft: typeof task.ec_remain_credits === "number" ? task.ec_remain_credits : null };
}
