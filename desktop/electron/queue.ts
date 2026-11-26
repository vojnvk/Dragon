import { randomUUID } from "node:crypto";
import type { DownloadJob, DownloadRequest } from "../shared/api";
import { getSettings } from "./settings";
import { cancelDownload, startDownload } from "./ytdlp";
import { MAX_BACKOFFS, clampParallel, cooldownMs, isRateLimited, siteOf, startGapMs } from "./ytdlp-core";

/**
 * The download queue. Any number of links can be added; a few run at once
 * (Settings → Simultaneous downloads) and the rest wait their turn.
 *
 * Staying under the sites' bot detection comes down to looking like a person:
 * - starts on the same site are spaced a few seconds apart, with jitter;
 * - when a site does say "429" or "are you a bot", everything for that site
 *   pauses for a minute (then two, then four) and the job is tried again,
 *   instead of hammering on or dropping to a low-quality fallback.
 * YouTube and Facebook are paced separately, so one never holds up the other.
 */

type Entry = DownloadJob & { backoffs: number };

/** Insertion order is queue order; a job retried after a pause keeps its place. */
const jobs = new Map<string, Entry>();
/** Per site: the earliest moment the next download there may start. */
const nextStart = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | null = null;
/** Finished since the queue was last idle, for the "all done" notification. */
let finishedBatch: DownloadJob[] = [];

type Listener = {
  update(job: DownloadJob): void;
  /** Nothing left running or waiting; `done` are the ones that succeeded. */
  idle(done: DownloadJob[]): void;
};
let listener: Listener = { update: () => {}, idle: () => {} };

export function onQueue(l: Listener): void {
  listener = l;
}

const live = (j: DownloadJob) => j.status === "downloading" || j.status === "merging";
const waiting = (j: DownloadJob) => j.status === "queued";

function view(entry: Entry): DownloadJob {
  const { backoffs, ...job } = entry;
  void backoffs;
  return job;
}

function emit(job: Entry): void {
  listener.update(view(job));
}

export function listJobs(): DownloadJob[] {
  return [...jobs.values()].map(view);
}

/** Overall progress of what is running, 0–1, or null when nothing is. */
export function overallProgress(): { fraction: number; merging: boolean } | null {
  const running = [...jobs.values()].filter(live);
  if (running.length === 0) return null;
  const fraction = running.reduce((sum, j) => sum + j.percent, 0) / running.length / 100;
  return { fraction, merging: running.every((j) => j.status === "merging") };
}

export function addJobs(reqs: DownloadRequest[]): DownloadJob[] {
  const added: DownloadJob[] = [];
  for (const req of reqs) {
    // The same video at the same quality already on its way: hand that one back.
    const existing = [...jobs.values()].find(
      (j) => j.url === req.url && j.quality === req.quality && (live(j) || waiting(j)),
    );
    if (existing) {
      added.push(view(existing));
      continue;
    }
    const job: Entry = {
      id: randomUUID(),
      url: req.url,
      quality: req.quality,
      title: req.title,
      status: "queued",
      percent: 0,
      speed: null,
      eta: null,
      waitUntil: null,
      filePath: null,
      filename: null,
      size: null,
      restricted: false,
      error: null,
      backoffs: 0,
    };
    jobs.set(job.id, job);
    emit(job);
    added.push(view(job));
  }
  pump();
  return added;
}

export function cancelJob(id: string): void {
  const job = jobs.get(id);
  if (!job) return;
  if (waiting(job)) {
    Object.assign(job, { status: "cancelled", waitUntil: null });
    emit(job);
    settle();
  } else if (live(job)) {
    // The running download reports back as cancelled and finish() takes it from there.
    cancelDownload(id);
  }
}

export function cancelAllJobs(): void {
  for (const job of jobs.values()) cancelJob(job.id);
}

/** Forget everything that is over; returns what is left. */
export function clearFinished(): DownloadJob[] {
  for (const [id, job] of jobs) {
    if (!live(job) && !waiting(job)) jobs.delete(id);
  }
  return listJobs();
}

function siteKey(url: string): string {
  return siteOf(url) ?? "other";
}

/** Start whatever may start now, and arrange to come back for the rest. */
function pump(): void {
  if (timer) clearTimeout(timer);
  timer = null;

  const limit = clampParallel(getSettings().parallelDownloads);
  const now = Date.now();
  let running = [...jobs.values()].filter(live).length;
  let soonest = Number.POSITIVE_INFINITY;

  for (const job of jobs.values()) {
    if (running >= limit) break;
    if (!waiting(job)) continue;
    const site = siteKey(job.url);
    const ready = Math.max(nextStart.get(site) ?? 0, job.waitUntil ?? 0);
    if (ready > now) {
      soonest = Math.min(soonest, ready);
      continue;
    }
    nextStart.set(site, now + startGapMs());
    running += 1;
    void launch(job);
  }

  if (running < limit && Number.isFinite(soonest)) {
    timer = setTimeout(pump, Math.max(50, soonest - now));
  }
}

async function launch(job: Entry): Promise<void> {
  Object.assign(job, { status: "downloading", percent: 0, speed: null, eta: null, waitUntil: null, error: null });
  emit(job);

  try {
    const result = await startDownload(job.id, { url: job.url, quality: job.quality, title: job.title }, (p) => {
      // The end state comes from the result below; only the running states matter here.
      if (p.status !== "downloading" && p.status !== "merging") return;
      Object.assign(job, { status: p.status, percent: p.percent, speed: p.speed, eta: p.eta });
      if (p.title && !job.title) job.title = p.title;
      emit(job);
    });

    if (result.status === "error" && isRateLimited(result.error ?? "") && job.backoffs < MAX_BACKOFFS) {
      backOff(job);
      return;
    }

    Object.assign(job, {
      status: result.status,
      percent: result.status === "done" ? 100 : job.percent,
      speed: null,
      eta: null,
      filePath: result.filePath,
      filename: result.filename,
      size: result.size,
      restricted: result.restricted,
      error: result.error,
      title: job.title || result.filename || job.url,
    });
    if (result.status === "done") finishedBatch.push(view(job));
    emit(job);
  } catch (e) {
    Object.assign(job, { status: "error", speed: null, eta: null, error: e instanceof Error ? e.message : "Download failed." });
    emit(job);
  } finally {
    settle();
  }
}

/** The site asked us to slow down: pause everything bound for it, then try this one again. */
function backOff(job: Entry): void {
  job.backoffs += 1;
  const site = siteKey(job.url);
  const until = Date.now() + cooldownMs(job.backoffs);
  nextStart.set(site, Math.max(nextStart.get(site) ?? 0, until));

  Object.assign(job, { status: "queued", percent: 0, speed: null, eta: null, error: null });
  for (const other of jobs.values()) {
    if (waiting(other) && siteKey(other.url) === site) {
      other.waitUntil = Math.max(other.waitUntil ?? 0, until);
      emit(other);
    }
  }
}

function settle(): void {
  pump();
  const busy = [...jobs.values()].some((j) => live(j) || waiting(j));
  if (!busy && finishedBatch.length > 0) {
    const done = finishedBatch;
    finishedBatch = [];
    listener.idle(done);
  }
}

/** The setting changed: more slots may have opened up. */
export function parallelChanged(): void {
  pump();
}
