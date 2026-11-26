"use client";

import { useEffect, useState } from "react";
import type { DownloadJob } from "@/shared/api";
import { SITE_NAMES, siteOf } from "@/shared/sites";
import { dragon } from "@/app/lib/dragon";
import { CheckIcon, FolderIcon, RefreshIcon, XIcon } from "./icons";

type Props = {
  jobs: DownloadJob[];
  onJobs: (jobs: DownloadJob[]) => void;
  onRetry: (job: DownloadJob) => void;
};

function humanSize(bytes: number | null): string {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function humanEta(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return "";
  return seconds < 60 ? `${Math.round(seconds)}s left` : `${clock(seconds)} left`;
}

function qualityLabel(q: string): string {
  if (q === "best") return "Best";
  if (q === "audio") return "Audio";
  return `${q}p`;
}

const active = (j: DownloadJob) => j.status === "downloading" || j.status === "merging";

/** Re-render once a second while anything is counting down a pause. */
function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [enabled]);
  return now;
}

function statusLine(job: DownloadJob, now: number): string {
  if (job.status === "merging") return job.quality === "audio" ? "Converting…" : "Merging video and audio…";
  if (job.status === "downloading") {
    return [`${Math.round(job.percent)}%`, job.speed, humanEta(job.eta)].filter(Boolean).join("  ·  ");
  }
  if (job.status === "queued") {
    if (job.waitUntil && job.waitUntil > now) {
      const site = SITE_NAMES[siteOf(job.url) ?? "youtube"];
      return `${site} asked to slow down — resuming in ${clock((job.waitUntil - now) / 1000)}`;
    }
    return "Waiting";
  }
  if (job.status === "cancelled") return "Cancelled";
  if (job.status === "error") return job.error ?? "Download failed.";
  return [job.filename, humanSize(job.size)].filter(Boolean).join("  ·  ");
}

export function DownloadList({ jobs, onJobs, onRetry }: Props) {
  const paused = jobs.some((j) => j.status === "queued" && j.waitUntil);
  const now = useNow(paused);

  if (jobs.length === 0) return null;

  const running = jobs.filter(active).length;
  const queued = jobs.filter((j) => j.status === "queued").length;
  const done = jobs.filter((j) => j.status === "done").length;
  const finished = jobs.length - running - queued;

  return (
    <section className="rise-in space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xs font-medium uppercase tracking-wider text-muted">
          Downloads
          <span className="ml-2 normal-case tracking-normal tabular-nums text-muted/80">
            {[
              running ? `${running} running` : null,
              queued ? `${queued} waiting` : null,
              done ? `${done} saved` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </h2>
        <div className="flex gap-2">
          {running + queued > 0 && (
            <button type="button" onClick={() => dragon().download.cancelAll()} className="btn-secondary h-7 px-2.5 text-xs">
              Cancel all
            </button>
          )}
          {finished > 0 && (
            <button
              type="button"
              onClick={async () => onJobs(await dragon().download.clear())}
              className="btn-secondary h-7 px-2.5 text-xs"
            >
              Clear finished
            </button>
          )}
        </div>
      </div>

      <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
        {jobs.map((job) => {
          const failed = job.status === "error";
          return (
            <li key={job.id} className="space-y-2 px-4 py-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className={`truncate text-sm ${job.title ? "" : "font-mono text-xs text-muted"}`} title={job.title || job.url}>
                    {job.status === "done" && <CheckIcon className="mr-1.5 inline-block text-success" />}
                    {job.title || job.url}
                  </p>
                  <p
                    className={`text-xs tabular-nums ${failed ? "text-accent" : "text-muted"} ${failed ? "" : "truncate"}`}
                    role={failed ? "alert" : undefined}
                  >
                    <span className="mr-2 rounded border border-line px-1 py-px font-mono text-[10px] text-muted">
                      {qualityLabel(job.quality)}
                    </span>
                    {statusLine(job, now)}
                  </p>
                </div>

                {(active(job) || job.status === "queued") && (
                  <button
                    type="button"
                    aria-label="Cancel"
                    title="Cancel"
                    onClick={() => dragon().download.cancel(job.id)}
                    className="btn-secondary h-8 w-8 shrink-0 px-0"
                  >
                    <XIcon />
                  </button>
                )}
                {job.status === "done" && job.filePath && (
                  <button
                    type="button"
                    aria-label="Show in folder"
                    title="Show in folder"
                    onClick={() => dragon().shell.showItemInFolder(job.filePath!)}
                    className="btn-secondary h-8 w-8 shrink-0 px-0"
                  >
                    <FolderIcon />
                  </button>
                )}
                {(failed || job.status === "cancelled") && (
                  <button
                    type="button"
                    aria-label="Try again"
                    title="Try again"
                    onClick={() => onRetry(job)}
                    className="btn-secondary h-8 w-8 shrink-0 px-0"
                  >
                    <RefreshIcon />
                  </button>
                )}
              </div>

              {active(job) && (
                <div className="h-1 overflow-hidden rounded-full bg-background">
                  <div
                    className={`h-full rounded-full bg-accent transition-[width] duration-300 ease-out ${
                      job.status === "merging" ? "bar-indeterminate" : ""
                    }`}
                    style={{ width: `${job.percent}%` }}
                  />
                </div>
              )}

              {job.status === "done" && job.restricted && (
                <p className="text-xs leading-relaxed text-warning">
                  Only a lower-quality stream was reachable. Update yt-dlp in Settings — a stale copy is almost
                  always the cause.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
