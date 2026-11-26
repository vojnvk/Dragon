"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DownloadJob, DownloadRequest, Settings, SpeechStage, Transcript, VideoInfo } from "@/shared/api";
import { SITE_NAMES, extractUrls, isSupportedUrl, siteOf } from "@/shared/sites";
import { dragon, useInElectron, usePlatform } from "./lib/dragon";
import { DownloadList } from "./components/DownloadList";
import { SettingsSheet } from "./components/SettingsSheet";
import { TranscriptDialog } from "./components/TranscriptDialog";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  ExternalIcon,
  FolderIcon,
  ImageIcon,
  SettingsIcon,
  TextIcon,
  Spinner,
  XIcon,
} from "./components/icons";


/** The entry in the transcript list that is not a caption track: AI33 speech-to-text. */
const SPEECH = "speech-to-text";

const STAGE_LABELS: Record<SpeechStage, string> = {
  audio: "Getting audio",
  uploading: "Uploading",
  transcribing: "Transcribing",
};

export default function Home() {
  const [url, setUrl] = useState("");
  const [info, setInfo] = useState<VideoInfo | null>(null);
  const [quality, setQuality] = useState("best");
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [thumb, setThumb] = useState<"idle" | "saving" | "saved">("idle");
  const [captionLang, setCaptionLang] = useState("");
  const [transcript, setTranscript] = useState<{
    busy: boolean;
    result: Transcript | null;
    open: boolean;
  }>({ busy: false, result: null, open: false });
  const [stage, setStage] = useState<SpeechStage | null>(null);
  // Kept with the key it was read for, so a new key never shows the old balance.
  const [balance, setBalance] = useState<{ key: string; credits: number | null; error: string | null } | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const platform = usePlatform();
  const inElectron = useInElectron();
  const inputRef = useRef<HTMLInputElement>(null);
  // IPC calls cannot be aborted; a stale reply is simply ignored.
  const lookupSeq = useRef(0);

  const lookup = useCallback(async (raw: string) => {
    const target = raw.trim();
    if (!target) return;
    const seq = ++lookupSeq.current;
    setFetching(true);
    setError(null);
    setInfo(null);
    setNotice(null);
    setThumb("idle");
    setTranscript({ busy: false, result: null, open: false });
    try {
      const data = await dragon().info(target);
      if (seq !== lookupSeq.current) return;
      setInfo(data);
      setQuality("best");
      setCaptionLang(data.captions[0]?.lang ?? SPEECH);
    } catch (e) {
      if (seq !== lookupSeq.current) return;
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      if (seq === lookupSeq.current) setFetching(false);
    }
  }, []);

  const enqueueAll = useCallback(async (urls: string[]) => {
    setError(null);
    try {
      await dragon().download.add(urls.map((u) => ({ url: u, quality: "best", title: "" })));
      setNotice(`Added ${urls.length} links to the queue at the best quality.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add to the queue.");
    }
  }, []);

  // Boot: settings, platform, queue feed, global shortcuts.
  useEffect(() => {
    if (!inElectron) return;
    const api = dragon();
    void api.settings.get().then(setSettings);

    void api.download.list().then(setJobs);
    const offUpdate = api.download.onUpdate((job) =>
      setJobs((prev) => {
        const at = prev.findIndex((j) => j.id === job.id);
        if (at === -1) return [...prev, job];
        const next = prev.slice();
        next[at] = job;
        return next;
      }),
    );
    const offStage = api.speech.onStage(setStage);

    // Paste a link anywhere in the window and it is looked up straight away.
    // Paste several and they all go into the queue at the best quality.
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text") ?? "";
      const urls = extractUrls(text);
      if (urls.length > 1) {
        e.preventDefault();
        setUrl("");
        void enqueueAll(urls);
        return;
      }
      if (!isSupportedUrl(text)) return;
      e.preventDefault();
      setUrl(text.trim());
      void lookup(text);
    };
    const onKey = (e: KeyboardEvent) => {
      const mod = api.platform === "darwin" ? e.metaKey : e.ctrlKey;
      if (mod && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((o) => !o);
      }
    };
    document.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKey);
    return () => {
      offUpdate();
      offStage();
      document.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKey);
    };
  }, [inElectron, lookup, enqueueAll]);

  async function enqueue(reqs: DownloadRequest[]) {
    setError(null);
    try {
      await dragon().download.add(reqs);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add to the queue.");
    }
  }

  function startDownload() {
    if (!info) return;
    void enqueue([{ url: info.webpageUrl, quality, title: info.title }]);
  }

  async function saveThumbnail() {
    if (!info) return;
    setThumb("saving");
    try {
      await dragon().saveThumbnail(info.thumbnail, info.title);
      setThumb("saved");
      setTimeout(() => setThumb("idle"), 1800);
    } catch (e) {
      setThumb("idle");
      setError(e instanceof Error ? e.message : "Could not save the thumbnail.");
    }
  }

  const apiKey = settings?.ai33ApiKey ?? "";
  const speech = captionLang === SPEECH;

  // What the AI33 account can afford, to show beside the estimate.
  useEffect(() => {
    if (!info || !speech || !apiKey) return;
    let stale = false;
    dragon()
      .speech.credits()
      .then(
        (credits) => !stale && setBalance({ key: apiKey, credits, error: null }),
        (e) =>
          !stale &&
          setBalance({ key: apiKey, credits: null, error: e instanceof Error ? e.message : "Could not reach AI33." }),
      );
    return () => {
      stale = true;
    };
  }, [info, speech, apiKey]);

  async function saveTranscript() {
    if (!info || !captionLang) return;
    // Speech-to-text can take minutes; the video on screen may have changed by then.
    const seq = lookupSeq.current;
    setError(null);
    setStage(null);
    setTranscript({ busy: true, result: null, open: false });
    try {
      const result = speech
        ? await dragon().speech.transcribe(info.webpageUrl)
        : await dragon().transcript(info.webpageUrl, captionLang);
      if (seq !== lookupSeq.current) return;
      setTranscript({ busy: false, result, open: false });
      if (typeof result.creditsLeft === "number") setBalance({ key: apiKey, credits: result.creditsLeft, error: null });
    } catch (e) {
      if (seq !== lookupSeq.current) return;
      setTranscript({ busy: false, result: null, open: false });
      setError(e instanceof Error ? e.message : "Could not fetch the transcript.");
    }
  }

  async function copyTitle() {
    if (!info) return;
    await navigator.clipboard.writeText(info.title);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }

  // This video at this quality, if it is already in the queue.
  const queued = info
    ? jobs.find(
        (j) =>
          j.url === info.webpageUrl &&
          j.quality === quality &&
          (j.status === "queued" || j.status === "downloading" || j.status === "merging"),
      )
    : undefined;
  const savedBefore = info ? jobs.some((j) => j.url === info.webpageUrl && j.status === "done") : false;
  const account = balance && balance.key === apiKey ? balance : null;
  const short =
    account?.credits != null && info?.speechCredits != null && account.credits < info.speechCredits;

  if (inElectron === false) {
    return (
      <main className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 py-24 text-center">
        <h1 className="text-lg font-medium">Dragon runs as a desktop app</h1>
        <p className="text-sm text-muted">
          This page is being viewed in a browser. Start it with <code className="font-mono">npm run dev</code>{" "}
          and use the Electron window instead.
        </p>
      </main>
    );
  }

  return (
    <main className="relative mx-auto flex w-full max-w-2xl flex-col gap-8 px-6 pb-12 pt-10 sm:pt-14">
      <header className="flex items-start justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-[2.25rem]">Dragon</h1>
          <p className="text-sm text-muted">
            Paste a YouTube or Facebook link — anywhere in the window. Best quality video, thumbnail, and title.
            Paste a whole list and they all download.
          </p>
        </div>
        <button
          type="button"
          aria-label="Settings"
          title={`Settings (${platform === "darwin" ? "⌘" : "Ctrl+"},)`}
          onClick={() => setSettingsOpen(true)}
          className="mt-1 shrink-0 rounded-xl border border-line p-2.5 text-muted transition-colors hover:border-foreground/30 hover:text-foreground"
        >
          <SettingsIcon />
        </button>
      </header>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const urls = extractUrls(url);
          if (urls.length > 1) {
            setUrl("");
            void enqueueAll(urls);
          } else void lookup(url);
        }}
        className="flex flex-col gap-3 sm:flex-row"
      >
        <input
          ref={inputRef}
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="YouTube or Facebook link — or paste several"
          required
          autoFocus
          spellCheck={false}
          className="field flex-1"
        />
        <button type="submit" disabled={fetching || !url.trim()} className="btn-primary min-w-[6.5rem]">
          {fetching ? <Spinner /> : null}
          {fetching ? "Loading" : "Fetch"}
        </button>
      </form>

      {notice && !error && (
        <p className="rise-in rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">{notice}</p>
      )}

      {error && (
        <p role="alert" className="rise-in rounded-xl border border-accent/40 bg-accent/10 px-4 py-3 text-sm text-accent">
          {error}
        </p>
      )}

      {info && (
        <section className="rise-in overflow-hidden rounded-2xl border border-line bg-surface">
          <div className="relative aspect-video w-full bg-black">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={info.thumbnail} alt="" className="h-full w-full object-cover" draggable={false} />
            {info.durationLabel && (
              <span className="absolute bottom-3 right-3 rounded-md bg-black/70 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-white backdrop-blur">
                {info.durationLabel}
              </span>
            )}
          </div>

          <div className="space-y-5 p-5">
            <div className="space-y-2">
              <div className="flex items-start gap-3">
                <h2 className="flex-1 text-lg font-medium leading-snug">{info.title}</h2>
                <button
                  type="button"
                  onClick={copyTitle}
                  className="btn-secondary h-8 shrink-0 px-2.5 text-xs"
                  aria-live="polite"
                >
                  {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
                  <span className="w-[4.5rem] text-left">{copied ? "Copied" : "Copy title"}</span>
                </button>
              </div>
              <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
                {[
                  info.channel,
                  info.viewCount ? `${info.viewCount.toLocaleString()} views` : null,
                  info.uploadDate,
                ]
                  .filter(Boolean)
                  .map((part, i) => (
                    <span key={i} className="flex items-center gap-2">
                      {i > 0 && <span aria-hidden>·</span>}
                      {part}
                    </span>
                  ))}
                <button
                  type="button"
                  onClick={() => dragon().shell.openExternal(info.webpageUrl)}
                  className="inline-flex items-center gap-1 text-muted transition-colors hover:text-foreground"
                >
                  <span aria-hidden>·</span> Open on {SITE_NAMES[siteOf(info.webpageUrl) ?? "youtube"]} <ExternalIcon width={12} height={12} />
                </button>
              </p>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row">
              <select
                value={quality}
                onChange={(e) => setQuality(e.target.value)}
                aria-label="Quality"
                className="field h-11 sm:w-auto sm:min-w-[11rem]"
              >
                {info.qualities.map((q) => (
                  <option key={q.value} value={q.value}>
                    {q.label}
                  </option>
                ))}
              </select>

              {queued ? (
                <button type="button" onClick={() => dragon().download.cancel(queued.id)} className="btn-secondary h-11 flex-1">
                  <XIcon />{" "}
                  {queued.status === "queued" ? "Queued — cancel" : `${Math.round(queued.percent)}% — cancel`}
                </button>
              ) : (
                <button type="button" onClick={startDownload} className="btn-primary flex-1">
                  <DownloadIcon /> {savedBefore ? "Download again" : "Download video"}
                </button>
              )}

              <button
                type="button"
                onClick={saveThumbnail}
                disabled={thumb === "saving"}
                className="btn-secondary h-11"
              >
                {thumb === "saved" ? <CheckIcon className="text-success" /> : <ImageIcon />}
                {thumb === "saved" ? "Saved" : "Thumbnail"}
              </button>
            </div>

            {/* Transcript: subtitles or auto-captions flattened to a .txt, or the audio put through speech-to-text */}
            <div className="space-y-2">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <select
                  value={captionLang}
                  onChange={(e) => setCaptionLang(e.target.value)}
                  disabled={transcript.busy}
                  aria-label="Transcript source"
                  className="field h-9 text-xs sm:w-auto sm:min-w-[11rem]"
                >
                  {info.captions.map((c) => (
                    <option key={c.lang} value={c.lang}>
                      {c.label}
                    </option>
                  ))}
                  <option value={SPEECH}>Speech to text (AI33)</option>
                </select>
                {speech && !apiKey ? (
                  <button type="button" onClick={() => setSettingsOpen(true)} className="btn-secondary h-9">
                    <SettingsIcon width={14} height={14} /> Add API key
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={saveTranscript}
                    disabled={transcript.busy}
                    className="btn-secondary h-9"
                  >
                    {transcript.busy ? <Spinner /> : <TextIcon />}
                    {transcript.busy ? (speech && stage ? STAGE_LABELS[stage] : "Fetching") : "Transcript"}
                  </button>
                )}
              </div>
              {speech && (
                <p className={`text-xs leading-relaxed ${short || account?.error ? "text-warning" : "text-muted"}`}>
                  {info.captions.length === 0 && "This video has no captions. "}
                  {!apiKey
                    ? "AI33 can transcribe the audio once its API key is in Settings."
                    : account?.error ??
                      [
                        info.speechCredits != null
                          ? `Transcribing the audio takes about ${info.speechCredits.toLocaleString()} AI33 credits`
                          : "Transcribing the audio is paid for in AI33 credits",
                        account?.credits != null ? `the account has ${account.credits.toLocaleString()}` : null,
                      ]
                        .filter(Boolean)
                        .join("; ") + "."}
                </p>
              )}
            </div>

            {transcript.result && (
              <button
                type="button"
                onClick={() => setTranscript((t) => ({ ...t, open: true }))}
                className="group relative w-full rounded-xl border border-line bg-background p-4 text-left transition-colors hover:border-foreground/30"
              >
                <p className="line-clamp-3 whitespace-pre-line text-sm leading-relaxed text-foreground/90">
                  {transcript.result.text}
                </p>
                {/* Appears after resting on the preview for a moment. */}
                <span
                  aria-hidden
                  className="pointer-events-none absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-foreground opacity-0 shadow-lg transition-opacity delay-500 duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
                >
                  <ExpandIcon /> Expand
                </span>
              </button>
            )}

          </div>
        </section>
      )}

      <DownloadList
        jobs={jobs}
        onJobs={setJobs}
        onRetry={(j) => void enqueue([{ url: j.url, quality: j.quality, title: j.title }])}
      />

      {settings && (
        <footer className="mt-auto flex items-center gap-2 text-xs text-muted">
          <FolderIcon className="shrink-0" />
          <span className="shrink-0">Saving to</span>
          <button
            type="button"
            onClick={() => dragon().shell.openPath(settings.downloadDir)}
            title="Open folder"
            className="min-w-0 truncate font-mono text-foreground/70 transition-colors hover:text-foreground"
          >
            {settings.downloadDir}
          </button>
          <button
            type="button"
            onClick={async () => {
              const dir = await dragon().settings.chooseDownloadDir();
              if (dir) setSettings({ ...settings, downloadDir: dir });
            }}
            className="shrink-0 underline decoration-line underline-offset-4 transition-colors hover:text-foreground"
          >
            Change
          </button>
        </footer>
      )}

      {info && transcript.result && (
        <TranscriptDialog
          open={transcript.open}
          onClose={() => setTranscript((t) => ({ ...t, open: false }))}
          title={info.title}
          transcript={transcript.result}
        />
      )}

      {settings && (
        <SettingsSheet
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          settings={settings}
          onSettings={setSettings}
          platform={platform}
        />
      )}
    </main>
  );
}
