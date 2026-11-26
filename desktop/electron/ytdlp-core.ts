/**
 * Pure yt-dlp helpers: argument building and output parsing. Nothing in here
 * touches the filesystem or spawns anything, so it is unit tested directly.
 */

import { siteOf } from "../shared/sites.ts";

export { extractUrls, isSupportedUrl, isYouTubeUrl, siteOf } from "../shared/sites.ts";

export const CORE_ARGS = ["--no-playlist", "--no-warnings", "--ignore-config", "--no-cache-dir"];

// The title goes last: it is the one field that can itself contain "|".
export const PROGRESS_TEMPLATE =
  "download:PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.title)s";

/**
 * Per-site extras. Facebook titles a reel "179K views · 4.1K reactions | Real
 * title | Page name"; keep the middle so the card and the filename read well.
 */
export function siteArgs(url: string): string[] {
  if (siteOf(url) !== "facebook") return [];
  return [
    "--replace-in-metadata",
    "title",
    String.raw`^[^|]*\b(?:views|reactions)\b[^|]*\| (.*?)(?: \| [^|]*)?$`,
    String.raw`\1`,
  ];
}

/** yt-dlp errors are noisy; surface the first meaningful line. */
export function cleanError(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => l.startsWith("ERROR:")) ?? lines[lines.length - 1] ?? "";
  return line.replace(/^ERROR:\s*/, "").slice(0, 300);
}

/** Build a yt-dlp format selector for the requested quality. */
export function formatSelector(quality: string): { format: string; audioOnly: boolean } {
  if (quality === "audio") {
    return { format: "ba[ext=m4a]/ba/b", audioOnly: true };
  }
  if (quality === "best") {
    return { format: "bv*+ba/b", audioOnly: false };
  }
  const height = Number.parseInt(quality, 10);
  if (Number.isFinite(height) && height > 0) {
    return {
      format: `bv*[height<=${height}]+ba/b[height<=${height}]/bv*+ba/b`,
      audioOnly: false,
    };
  }
  return { format: "bv*+ba/b", audioOnly: false };
}

function num(raw: string | undefined): number | null {
  if (!raw || raw === "NA" || raw === "None") return null;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

export function humanSpeed(bytesPerSecond: number | null): string | null {
  if (!bytesPerSecond) return null;
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let value = bytesPerSecond;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export type ProgressLine =
  | { kind: "progress"; percent: number | null; speed: string | null; eta: number | null; title: string | null }
  | { kind: "merging" };

/**
 * Interpret one line of yt-dlp output. Progress lines come from
 * PROGRESS_TEMPLATE; the merge phase is recognised by its postprocessor tags.
 */
export function parseProgressLine(line: string): ProgressLine | null {
  if (line.startsWith("PROG|")) {
    const [, downloaded, total, estimate, speed, eta, ...rest] = line.split("|");
    const have = num(downloaded);
    const want = num(total) ?? num(estimate);
    const title = rest.join("|").trim();
    return {
      kind: "progress",
      percent: have !== null && want ? Math.min(100, (have / want) * 100) : null,
      speed: humanSpeed(num(speed)),
      eta: num(eta),
      title: title && title !== "NA" ? title : null,
    };
  }
  if (line.includes("[Merger]") || line.includes("[ExtractAudio]") || line.includes("[VideoRemuxer]")) {
    return { kind: "merging" };
  }
  return null;
}

/** Errors worth retrying on the restricted fallback client. */
export function isGated(stderr: string): boolean {
  return /403|Forbidden|PO Token|format is not available|Sign in to confirm/i.test(stderr);
}

/**
 * The site telling us to slow down rather than refusing the video: worth a
 * pause and another try, not an error. "not a bot" is YouTube's wording when
 * too much traffic comes from one address.
 */
export function isRateLimited(message: string): boolean {
  return /\b429\b|Too Many Requests|rate[- ]?limit|not a bot|try again later/i.test(message);
}

/**
 * Pause before the next start on the same site. Randomised so a long batch
 * does not hit the site at a machine-regular interval.
 */
export function startGapMs(random: number = Math.random()): number {
  return Math.round(2_500 + random * 4_000);
}

/** Pause after being rate limited: 1, 2, then 4 minutes, plus up to 20 s of jitter. */
export function cooldownMs(backoffs: number, random: number = Math.random()): number {
  return 60_000 * 2 ** Math.max(0, backoffs - 1) + Math.round(random * 20_000);
}

export const MAX_BACKOFFS = 3;

/** Simultaneous downloads the user may choose between; 3 is the default. */
export const PARALLEL_RANGE = { min: 1, max: 6, fallback: 3 };

export function clampParallel(value: unknown): number {
  const n = typeof value === "number" ? Math.round(value) : Number.NaN;
  if (!Number.isFinite(n)) return PARALLEL_RANGE.fallback;
  return Math.min(PARALLEL_RANGE.max, Math.max(PARALLEL_RANGE.min, n));
}

export function explain(message: string): string {
  if (/DRM/i.test(message)) {
    return `${message} — this video is DRM protected and cannot be downloaded.`;
  }
  if (/Sign in to confirm/i.test(message)) {
    return `${message} — YouTube wants a signed-in session. Set a cookies source in Settings.`;
  }
  // yt-dlp's own login hint names its CLI flags, which mean nothing here.
  if (/--cookies|registered users/i.test(message)) {
    const short = message.replace(/[.:]?\s*Use --cookies.*$/, "");
    return `${short} — this video needs a signed-in session. Set a cookies source in Settings.`;
  }
  if (/403|Forbidden|PO Token/i.test(message)) {
    return `${message} — a stale yt-dlp is the usual cause. Update yt-dlp in Settings and try again.`;
  }
  return message;
}

export function formatDuration(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds)) return "";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export type CaptionLine = { start: number; text: string };

/**
 * YouTube's json3 caption format: a list of events, each with a start time in
 * ms and text segments. Auto-captions arrive as one event per phrase, manual
 * subtitles as one per cue.
 */
export function json3ToLines(raw: string): CaptionLine[] {
  const data = JSON.parse(raw) as { events?: { tStartMs?: number; segs?: { utf8?: string }[] }[] };
  const lines: CaptionLine[] = [];
  for (const event of data.events ?? []) {
    const text = (event.segs ?? [])
      .map((s) => s.utf8 ?? "")
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (text) lines.push({ start: (event.tStartMs ?? 0) / 1000, text });
  }
  return lines;
}

export function json3ToText(raw: string): string {
  return json3ToLines(raw)
    .map((l) => l.text)
    .join("\n");
}

/** "[m:ss] text" per line; hours appear only when a video is that long. */
export function linesWithTimestamps(lines: CaptionLine[]): string {
  return lines.map((l) => `[${formatDuration(l.start) || "0:00"}] ${l.text}`).join("\n");
}

/**
 * SRT and WebVTT: blocks separated by a blank line, each with a
 * "start --> end" row and the text under it. Facebook serves its captions as
 * SRT, and so does AI33.
 */
export function cuesToLines(raw: string): CaptionLine[] {
  const lines: CaptionLine[] = [];
  for (const block of raw.replace(/^﻿/, "").split(/\r?\n[ \t]*\r?\n/)) {
    const rows = block.split(/\r?\n/);
    const at = rows.findIndex((r) => r.includes("-->"));
    if (at === -1) continue;
    const stamp = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(rows[at]);
    const text = rows
      .slice(at + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!stamp || !text) continue;
    const [, h, m, s, ms] = stamp;
    lines.push({ start: Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, "0")) / 1000, text });
  }
  return lines;
}

type ScribeWord = { text?: string; start?: number; end?: number; type?: string };

// A line this long is closed at the next comma, and at twice this regardless.
const LONG_LINE = 240;
// Silence long enough that whatever follows is a new thought.
const PAUSE_SECONDS = 3;

/**
 * ElevenLabs Scribe output (what AI33's speech-to-text returns): every word
 * with its own timing. Grouped here into one line per sentence, which reads
 * far better than subtitle-sized fragments.
 *
 * A full stop only ends the line when the next word does not start in lower
 * case, so "22. června 1941" and "tzv. druhá fronta" stay in one piece.
 */
export function scribeToLines(raw: string): CaptionLine[] {
  const parsed = JSON.parse(raw) as { words?: ScribeWord[] } | { words?: ScribeWord[] }[];
  const lines: CaptionLine[] = [];

  for (const part of Array.isArray(parsed) ? parsed : [parsed]) {
    const entries = part?.words ?? [];
    // Spaces arrive as entries of their own, which is what keeps scripts
    // written without them (Chinese, Japanese, Thai) intact.
    const spaced = entries.some((w) => w.type === "spacing");
    const words: { text: string; start?: number; end?: number; glue: string }[] = [];
    let glue = "";
    for (const entry of entries) {
      const text = (entry.text ?? "").trim();
      if (entry.type === "spacing" || !text) glue = " ";
      // Anything else is an audio event such as "(laughter)".
      else if ((entry.type ?? "word") === "word") {
        words.push({ text, start: entry.start, end: entry.end, glue: spaced ? glue : " " });
        glue = "";
      }
    }

    let start = 0;
    let line = "";
    let lastEnd: number | null = null;
    const close = () => {
      if (line) lines.push({ start, text: line });
      line = "";
    };

    words.forEach((word, i) => {
      const at = word.start ?? lastEnd ?? 0;
      if (line && lastEnd !== null && at - lastEnd > PAUSE_SECONDS) close();
      if (!line) start = at;
      line += line ? word.glue + word.text : word.text;
      lastEnd = word.end ?? at;

      const next = words[i + 1]?.text ?? "";
      const sentenceEnd = /[.!?…。！？]["'”’»)\]]*$/.test(word.text) && !/^["'“„«(\[]*\p{Ll}/u.test(next);
      const clauseEnd = line.length >= LONG_LINE && /[,;:]$/.test(word.text);
      if (sentenceEnd || clauseEnd || line.length >= LONG_LINE * 2) close();
    });
    close();
  }
  return lines;
}

/**
 * What AI33 charges to transcribe this much audio: 2 credits for every started
 * 0.8 s, which is the estimate its own site shows before a job is submitted.
 */
export function speechCredits(seconds: number | null): number | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.ceil(seconds / 0.8) * 2;
}

/** "vi_VN" → "Vietnamese". Facebook names its caption tracks by locale only. */
export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code.split(/[-_]/)[0]) ?? code;
  } catch {
    return code;
  }
}
