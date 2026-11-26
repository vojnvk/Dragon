import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  Caption,
  DownloadRequest,
  DownloadResult,
  Progress,
  SpeechStage,
  Transcript,
  VideoInfo,
} from "../shared/api";
import { MAX_UPLOAD_BYTES, transcribe } from "./ai33";
import { resolveFfmpeg, resolveYtdlp } from "./paths";
import { getSettings } from "./settings";
import {
  CORE_ARGS,
  PROGRESS_TEMPLATE,
  type CaptionLine,
  cleanError,
  cuesToLines,
  explain,
  formatDuration,
  formatSelector,
  isGated,
  isRateLimited,
  json3ToLines,
  languageName,
  linesWithTimestamps,
  parseProgressLine,
  siteArgs,
  siteOf,
  speechCredits,
} from "./ytdlp-core";

export class YtdlpMissingError extends Error {
  constructor() {
    super("yt-dlp is not installed. Open Settings and choose “Update yt-dlp”.");
    this.name = "YtdlpMissingError";
  }
}

function binary(): string {
  const found = resolveYtdlp();
  if (!found) throw new YtdlpMissingError();
  return found.path;
}

function baseArgs(): string[] {
  const args = [...CORE_ARGS];
  const ffmpeg = resolveFfmpeg();
  if (ffmpeg) args.push("--ffmpeg-location", ffmpeg);

  const { cookiesFile, cookiesFromBrowser } = getSettings();
  if (cookiesFile && existsSync(cookiesFile)) args.push("--cookies", cookiesFile);
  else if (cookiesFromBrowser) args.push("--cookies-from-browser", cookiesFromBrowser);
  return args;
}

/** Every yt-dlp started through run() that has not exited yet. */
const running = new Set<ChildProcess>();

/** Run yt-dlp and buffer stdout. For everything but the video download itself. */
function run(args: string[], timeoutMs = 60_000): Promise<string> {
  const exe = binary();
  return new Promise((resolve, reject) => {
    // Its own process group on POSIX, so killTree reaches the real yt-dlp too.
    const child = spawn(exe, args, { windowsHide: true, detached: process.platform !== "win32" });
    running.add(child);
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error("yt-dlp timed out"));
    }, timeoutMs);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      running.delete(child);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      running.delete(child);
      if (code === 0) resolve(out);
      else reject(new Error(explain(cleanError(err) || `yt-dlp exited with code ${code}`)));
    });
  });
}

export async function ytdlpVersion(): Promise<string | null> {
  if (!resolveYtdlp()) return null;
  try {
    return (await run(["--version"], 15_000)).trim();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Info

type RawFormat = { height?: number | null; vcodec?: string | null };
type RawThumb = { url?: string; width?: number };
type RawSubs = Record<string, { name?: string }[]>;

/**
 * Manual subtitles in every language they exist in, then auto-captions. On
 * YouTube that means the video's own language and English only: it offers
 * auto-captions machine translated into 150+ languages, and listing them all
 * would bury the useful ones. Elsewhere the few that exist are all real.
 */
function listCaptions(
  subs: RawSubs | undefined,
  auto: RawSubs | undefined,
  language: string | undefined,
  youtube: boolean,
): Caption[] {
  // Facebook names its tracks "und"; the locale they are filed under says more.
  const name = (lang: string, tracks: { name?: string }[]) => {
    const given = tracks[0]?.name;
    return given && given !== "und" ? given : languageName(lang);
  };
  const out: Caption[] = [];
  for (const [lang, tracks] of Object.entries(subs ?? {})) {
    out.push({ lang, label: name(lang, tracks), auto: false });
  }
  const wanted = youtube
    ? [...new Set([language, "en"].filter((l): l is string => Boolean(l)))]
    : Object.keys(auto ?? {});
  for (const lang of wanted) {
    const tracks = auto?.[lang];
    if (tracks && !out.some((c) => c.lang === lang)) {
      out.push({ lang, label: `${name(lang, tracks)} (auto)`, auto: true });
    }
  }
  return out;
}

// Highest quality first. yt-dlp lists these without checking they exist, and
// YouTube only generates the larger sizes for high-resolution uploads, so each
// candidate has to be probed before it is offered to the user.
const THUMB_LADDER = ["maxresdefault", "sddefault", "hq720", "hqdefault", "mqdefault", "default"];

async function bestThumbnail(
  id: string,
  info: { thumbnails?: RawThumb[]; thumbnail?: string },
  youtube: boolean,
) {
  for (const name of youtube ? THUMB_LADDER : []) {
    const candidate = `https://i.ytimg.com/vi/${id}/${name}.jpg`;
    const res = await fetch(candidate, { method: "HEAD" }).catch(() => null);
    if (res?.ok) return candidate;
  }
  const widest = (info.thumbnails ?? [])
    .filter((t): t is RawThumb & { url: string } => Boolean(t?.url))
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
  return widest?.url ?? info.thumbnail ?? "";
}

export async function fetchInfo(url: string): Promise<VideoInfo> {
  const youtube = siteOf(url) === "youtube";
  const json = await run([...baseArgs(), ...siteArgs(url), "--dump-single-json", url]);
  const info = JSON.parse(json) as {
    id: string;
    title: string;
    channel?: string;
    uploader?: string;
    duration?: number;
    view_count?: number;
    upload_date?: string;
    webpage_url?: string;
    formats?: RawFormat[];
    thumbnails?: RawThumb[];
    thumbnail?: string;
    subtitles?: RawSubs;
    automatic_captions?: RawSubs;
    language?: string;
  };

  const heights = [
    ...new Set(
      (info.formats ?? [])
        .filter((f) => f.vcodec && f.vcodec !== "none" && typeof f.height === "number")
        .map((f) => f.height as number),
    ),
  ].sort((a, b) => b - a);

  return {
    id: info.id,
    title: info.title,
    channel: info.channel ?? info.uploader ?? "",
    duration: info.duration ?? null,
    durationLabel: formatDuration(info.duration ?? null),
    viewCount: info.view_count ?? null,
    uploadDate: info.upload_date
      ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`
      : null,
    // Facebook reports its mobile redirect target; the pasted link is the nicer one.
    webpageUrl: youtube ? (info.webpage_url ?? url) : url,
    thumbnail: await bestThumbnail(info.id, info, youtube),
    qualities: [
      { value: "best", label: heights[0] ? `Best available (${heights[0]}p)` : "Best available" },
      ...heights.map((h) => ({ value: String(h), label: `${h}p` })),
      { value: "audio", label: "Audio only (m4a)" },
    ],
    captions: listCaptions(info.subtitles, info.automatic_captions, info.language, youtube),
    speechCredits: speechCredits(info.duration ?? null),
  };
}

// ---------------------------------------------------------------------------
// Download

/**
 * A current yt-dlp handles ordinary videos on the default client at full
 * quality. The android fallback exists only for the window after YouTube ships
 * a new defence and before nightly catches up: it usually still gets through,
 * but is capped at a single 360p progressive stream, so it is a last resort and
 * the UI says so when it fires.
 */
const ATTEMPTS: { extra: string[]; restricted: boolean }[] = [
  { extra: [], restricted: false },
  { extra: ["--extractor-args", "youtube:player_client=android"], restricted: true },
];

type Active = { id: string; child: ChildProcess | null; cancelled: boolean; dir: string };
/** Downloads in flight, by id. The queue decides how many that is. */
const active = new Map<string, Active>();

/**
 * The yt-dlp binaries are PyInstaller one-file builds: the executable we spawn
 * is a bootloader that runs the real program as a child process. Killing only
 * the parent leaves that child (and any ffmpeg it started) downloading away,
 * so the whole tree has to go.
 */
function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    // Spawned detached, so the pid is also a process group id.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export function cancelDownload(id: string): void {
  const state = active.get(id);
  if (!state) return;
  state.cancelled = true;
  if (state.child) killTree(state.child);
}

/** On quit: every download, and whatever else is still fetching captions or audio. */
export function killAll(): void {
  for (const id of active.keys()) cancelDownload(id);
  for (const child of running) killTree(child);
}

/**
 * yt-dlp writes `.part` files plus the separate video and audio streams before
 * merging, so it works in a scratch folder beside the destination and only the
 * finished file is moved into place. Same volume, so the move is a rename.
 */
async function runAttempt(
  state: Active,
  req: DownloadRequest,
  extra: string[],
  onProgress: (p: Progress) => void,
): Promise<{ ok: boolean; stderr: string }> {
  const { format, audioOnly } = formatSelector(req.quality);
  const args = [
    ...baseArgs(),
    ...siteArgs(req.url),
    ...extra,
    "-f",
    format,
    ...(audioOnly ? ["--extract-audio", "--audio-format", "m4a"] : ["--merge-output-format", "mp4"]),
    "-o",
    path.join(state.dir, "%(title).150B [%(id)s].%(ext)s"),
    "--retries",
    "5",
    "--fragment-retries",
    "5",
    "--concurrent-fragments",
    // Several downloads already run side by side; more connections per video
    // would only look like a flood to the site.
    "2",
    "--newline",
    "--progress",
    "--progress-template",
    PROGRESS_TEMPLATE,
    req.url,
  ];

  const progress: Progress = { id: state.id, status: "downloading", percent: 0, speed: null, eta: null };

  return new Promise((resolve) => {
    // `detached` puts the child in its own process group on POSIX so killTree
    // can take the whole group down; it has no effect on Windows.
    const child = spawn(binary(), args, { windowsHide: true, detached: process.platform !== "win32" });
    state.child = child;
    let stderr = "";
    let buffer = "";

    const consume = (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = parseProgressLine(raw.trim());
        if (!line) continue;
        if (line.kind === "merging") {
          progress.status = "merging";
          progress.percent = 100;
          progress.speed = null;
          progress.eta = null;
        } else {
          // Video and audio are fetched as separate files, so yt-dlp's percentage
          // restarts at 0 for the second one. Only ever move forwards; the audio
          // stream is a rounding error next to the video.
          if (line.percent !== null) progress.percent = Math.max(progress.percent, line.percent);
          progress.speed = line.speed;
          progress.eta = line.eta;
          progress.status = "downloading";
          if (line.title) progress.title = line.title;
        }
        onProgress({ ...progress });
      }
    };

    child.stdout.on("data", consume);
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      consume(d);
    });
    child.on("error", (e) => resolve({ ok: false, stderr: e.message }));
    child.on("close", (code) => resolve({ ok: code === 0, stderr }));
  });
}

/** Pick what yt-dlp produced: after a merge there is one file, otherwise the largest. */
async function pickOutput(dir: string): Promise<{ file: string; size: number } | null> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const files = entries.filter((f) => !f.endsWith(".part") && !f.endsWith(".ytdl"));
  let picked: { file: string; size: number } | null = null;
  for (const f of files) {
    const s = await stat(path.join(dir, f)).catch(() => null);
    if (s && (!picked || s.size > picked.size)) picked = { file: f, size: s.size };
  }
  return picked;
}

/**
 * Names handed out but not yet on disk. Two downloads of the same video can
 * finish together, and the second must not pick the name the first is about
 * to move into.
 */
const claimed = new Set<string>();

/** "Name.mp4" → "Name (2).mp4" until it no longer collides. */
function freeName(dir: string, filename: string): string {
  const ext = path.extname(filename);
  const stem = filename.slice(0, -ext.length || undefined);
  const taken = (name: string) => existsSync(path.join(dir, name)) || claimed.has(path.join(dir, name));
  let candidate = filename;
  for (let n = 2; taken(candidate); n += 1) {
    candidate = `${stem} (${n})${ext}`;
  }
  return candidate;
}

export async function startDownload(
  id: string,
  req: DownloadRequest,
  onProgress: (p: Progress) => void,
): Promise<DownloadResult> {
  if (active.has(id)) throw new Error("This download is already running.");
  // Fail before touching disk if the binary is gone.
  binary();

  const { downloadDir } = getSettings();
  const state: Active = { id, child: null, cancelled: false, dir: path.join(downloadDir, `.dragon-${id}`) };
  active.set(id, state);

  const result: DownloadResult = {
    id,
    status: "error",
    filePath: null,
    filename: null,
    size: null,
    restricted: false,
    error: null,
  };

  try {
    await mkdir(state.dir, { recursive: true });
    let lastError = "";

    // The fallback client is a YouTube thing; other sites get the one attempt.
    const attempts = siteOf(req.url) === "youtube" ? ATTEMPTS : ATTEMPTS.slice(0, 1);
    for (const attempt of attempts) {
      onProgress({ id, status: "downloading", percent: 0, speed: null, eta: null });
      const { ok, stderr } = await runAttempt(state, req, attempt.extra, onProgress);

      if (state.cancelled) {
        result.status = "cancelled";
        return result;
      }

      const output = ok ? await pickOutput(state.dir) : null;
      if (output) {
        const filename = freeName(downloadDir, output.file);
        const filePath = path.join(downloadDir, filename);
        claimed.add(filePath);
        try {
          await rename(path.join(state.dir, output.file), filePath);
        } finally {
          claimed.delete(filePath);
        }
        Object.assign(result, {
          status: "done",
          filePath,
          filename,
          size: output.size,
          restricted: attempt.restricted,
        });
        onProgress({ id, status: "done", percent: 100, speed: null, eta: null });
        return result;
      }

      lastError = stderr || lastError;
      // Only the gate is worth a second, lower-quality try. Being told to slow
      // down is not: the queue waits and retries at full quality instead.
      if (!isGated(stderr) || isRateLimited(stderr)) break;
      await rm(state.dir, { recursive: true, force: true }).catch(() => {});
      await mkdir(state.dir, { recursive: true });
    }

    result.error = explain(cleanError(lastError) || "yt-dlp could not download this video.");
    onProgress({ id, status: "error", percent: 0, speed: null, eta: null });
    return result;
  } catch (e) {
    result.error = e instanceof Error ? e.message : "Download failed.";
    return result;
  } finally {
    // Right after a kill, Windows can still hold the .part files for a moment.
    await rm(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    active.delete(id);
  }
}

// ---------------------------------------------------------------------------
// Transcript

/** YouTube serves json3; Facebook only SRT. */
const CAPTION_FILE = /\.(json3|srt|vtt)$/;

/** Flatten the lines to text and save them next to the videos. */
async function writeTranscript(lines: CaptionLine[], name: string): Promise<Transcript> {
  const { downloadDir } = getSettings();
  const text = lines.map((l) => l.text).join("\n");
  const filePath = path.join(downloadDir, freeName(downloadDir, name));
  await writeFile(filePath, `${text}\n`, "utf8");
  return { filePath, text, timed: linesWithTimestamps(lines) };
}

/**
 * Subtitles only, no media. yt-dlp writes `<name>.<lang>.<format>` into the
 * scratch folder; that is flattened to text and saved next to the videos.
 */
export async function fetchTranscript(url: string, lang: string): Promise<Transcript> {
  const { downloadDir } = getSettings();
  const scratch = path.join(downloadDir, `.dragon-${randomUUID()}`);
  await mkdir(scratch, { recursive: true });
  try {
    await run(
      [
        ...baseArgs(),
        ...siteArgs(url),
        "--skip-download",
        "--write-subs",
        "--write-auto-subs",
        "--sub-langs",
        lang,
        "--sub-format",
        "json3/srt/vtt",
        "-o",
        path.join(scratch, "%(title).150B [%(id)s]"),
        url,
      ],
      120_000,
    );
    const produced = (await readdir(scratch)).find((f) => CAPTION_FILE.test(f));
    if (!produced) throw new Error(`No ${lang} captions were available for this video.`);

    const raw = await readFile(path.join(scratch, produced), "utf8");
    const lines = produced.endsWith(".json3") ? json3ToLines(raw) : cuesToLines(raw);
    return await writeTranscript(lines, produced.replace(CAPTION_FILE, ".txt"));
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/** Videos being transcribed right now. Each job is paid for, so the same one never runs twice at once. */
const transcribing = new Set<string>();

/**
 * For a video with no captions: fetch only the audio and have AI33 turn the
 * speech into text. Saved the same way as a caption transcript.
 */
export async function transcribeSpeech(url: string, onStage: (stage: SpeechStage) => void): Promise<Transcript> {
  const { downloadDir, ai33ApiKey } = getSettings();
  if (!ai33ApiKey) throw new Error("Add an AI33 API key in Settings to transcribe audio.");
  if (transcribing.has(url)) throw new Error("This video is already being transcribed.");

  const scratch = path.join(downloadDir, `.dragon-${randomUUID()}`);
  transcribing.add(url);
  try {
    await mkdir(scratch, { recursive: true });
    onStage("audio");
    await run(
      [
        ...baseArgs(),
        ...siteArgs(url),
        "-f",
        formatSelector("audio").format,
        "--extract-audio",
        "--audio-format",
        "m4a",
        "-o",
        path.join(scratch, "%(title).150B [%(id)s].%(ext)s"),
        url,
      ],
      30 * 60_000,
    );
    const audio = await pickOutput(scratch);
    if (!audio) throw new Error("yt-dlp could not fetch the audio of this video.");
    if (audio.size > MAX_UPLOAD_BYTES) {
      throw new Error(
        `The audio is ${Math.round(audio.size / 1048576)} MB and AI33 takes 200 MB at most, so this video is too long to transcribe.`,
      );
    }

    const speech = await transcribe(ai33ApiKey, path.join(scratch, audio.file), onStage);
    const saved = await writeTranscript(speech.lines, `${path.parse(audio.file).name}.txt`);
    return { ...saved, creditsLeft: speech.creditsLeft };
  } finally {
    transcribing.delete(url);
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Thumbnail

const THUMB_HOSTS = new Set(["i.ytimg.com", "img.youtube.com", "i9.ytimg.com", "yt3.ggpht.com"]);
// Facebook serves thumbnails from per-region hosts like scontent-prg1-1.xx.fbcdn.net.
const isThumbHost = (host: string) => THUMB_HOSTS.has(host) || host.endsWith(".fbcdn.net");

export async function saveThumbnail(src: string, title: string): Promise<string> {
  const target = new URL(src);
  if (target.protocol !== "https:" || !isThumbHost(target.hostname)) {
    throw new Error("Only YouTube and Facebook thumbnails can be saved.");
  }
  const res = await fetch(target);
  if (!res.ok) throw new Error("Could not fetch that thumbnail.");

  const { downloadDir } = getSettings();
  await mkdir(downloadDir, { recursive: true });
  const ext = target.pathname.endsWith(".webp") ? "webp" : "jpg";
  const safe = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().slice(0, 120) || "thumbnail";
  const filePath = path.join(downloadDir, freeName(downloadDir, `${safe}.${ext}`));
  await writeFile(filePath, Buffer.from(await res.arrayBuffer()));
  return filePath;
}
