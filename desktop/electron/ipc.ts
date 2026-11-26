import { BrowserWindow, Notification, dialog, ipcMain, shell } from "electron";
import { mkdir } from "node:fs/promises";
import type { DownloadJob, DownloadRequest, Settings } from "../shared/api";
import { getSettings, setSettings } from "./settings";
import { updateYtdlp, ytdlpStatus } from "./update";
import { credits } from "./ai33";
import {
  addJobs,
  cancelAllJobs,
  cancelJob,
  clearFinished,
  listJobs,
  onQueue,
  overallProgress,
  parallelChanged,
} from "./queue";
import {
  fetchInfo,
  fetchTranscript,
  saveThumbnail,
  transcribeSpeech,
} from "./ytdlp";
import { clampParallel, isSupportedUrl } from "./ytdlp-core";

function requireSupported(url: unknown): string {
  const value = typeof url === "string" ? url.trim() : "";
  if (!isSupportedUrl(value)) throw new Error("That doesn't look like a YouTube or Facebook link.");
  return value;
}

/** Only ever open http(s) links in the system browser; anything else is refused. */
function requireWebUrl(url: unknown): string {
  const value = typeof url === "string" ? url : "";
  if (!/^https?:\/\//i.test(value)) throw new Error("Refusing to open a non-web URL.");
  return value;
}

/**
 * Registered once for the app's lifetime; the window is looked up per call
 * because macOS re-creates it after the last one is closed.
 */
export function registerIpc(getWindow: () => BrowserWindow | null): void {
  const target = (e: { sender: Electron.WebContents }) =>
    BrowserWindow.fromWebContents(e.sender) ?? getWindow();

  // -- window chrome ---------------------------------------------------------
  ipcMain.on("window:minimize", (e) => target(e)?.minimize());
  ipcMain.on("window:toggleMaximize", (e) => {
    const win = target(e);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on("window:close", (e) => target(e)?.close());
  ipcMain.handle("window:isMaximized", (e) => target(e)?.isMaximized() ?? false);

  // -- yt-dlp ------------------------------------------------------------------
  ipcMain.handle("info", (_e, url: unknown) => fetchInfo(requireSupported(url)));

  // The queue outlives any one window; whichever is open gets the updates.
  onQueue({
    update(job: DownloadJob) {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      win.webContents.send("download:update", job);
      // Mirror the whole queue into the taskbar / dock icon.
      const overall = overallProgress();
      if (!overall) win.setProgressBar(-1);
      else if (overall.merging) win.setProgressBar(1, { mode: "indeterminate" });
      else win.setProgressBar(Math.max(0.01, overall.fraction));
    },
    idle(done) {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      win.setProgressBar(-1);
      if (win.isFocused() || !Notification.isSupported()) return;
      const last = done[done.length - 1];
      const n = new Notification({
        title: done.length === 1 ? "Download finished" : `${done.length} downloads finished`,
        body: done.length === 1 ? (last.filename ?? last.title) : "Everything in the queue is saved.",
        silent: false,
      });
      n.on("click", () => {
        if (last.filePath) shell.showItemInFolder(last.filePath);
        win.show();
      });
      n.show();
    },
  });

  ipcMain.handle("download:add", async (_e, raw: unknown) => {
    const list = Array.isArray(raw) ? (raw as Partial<DownloadRequest>[]) : [];
    const reqs: DownloadRequest[] = list.map((r) => ({
      url: requireSupported(r?.url),
      quality: typeof r?.quality === "string" ? r.quality : "best",
      title: typeof r?.title === "string" ? r.title : "",
    }));
    await mkdir(getSettings().downloadDir, { recursive: true });
    return addJobs(reqs);
  });
  ipcMain.handle("download:list", () => listJobs());
  ipcMain.handle("download:cancel", (_e, id: unknown) => {
    if (typeof id === "string") cancelJob(id);
  });
  ipcMain.handle("download:cancelAll", () => cancelAllJobs());
  ipcMain.handle("download:clear", () => clearFinished());

  ipcMain.handle("transcript", (_e, url: unknown, lang: unknown) => {
    // The language goes into a yt-dlp argument; keep it to a BCP 47-ish tag,
    // or a locale like Facebook's vi_VN.
    const code = typeof lang === "string" && /^[a-zA-Z0-9_-]{2,20}$/.test(lang) ? lang : "en";
    return fetchTranscript(requireSupported(url), code);
  });

  ipcMain.handle("speech:transcribe", (e, url: unknown) =>
    transcribeSpeech(requireSupported(url), (stage) => {
      if (!e.sender.isDestroyed()) e.sender.send("speech:stage", stage);
    }),
  );
  ipcMain.handle("speech:credits", () => {
    const { ai33ApiKey } = getSettings();
    if (!ai33ApiKey) throw new Error("No AI33 API key is set.");
    return credits(ai33ApiKey);
  });

  ipcMain.handle("thumb:save", (_e, src: unknown, title: unknown) =>
    saveThumbnail(String(src ?? ""), typeof title === "string" ? title : "thumbnail"),
  );

  // -- shell -------------------------------------------------------------------
  ipcMain.on("shell:showItemInFolder", (_e, filePath: unknown) => {
    if (typeof filePath === "string" && filePath) shell.showItemInFolder(filePath);
  });
  ipcMain.on("shell:openPath", (_e, dir: unknown) => {
    if (typeof dir === "string" && dir) void shell.openPath(dir);
  });
  ipcMain.on("shell:openExternal", (_e, url: unknown) => void shell.openExternal(requireWebUrl(url)));

  // -- settings ----------------------------------------------------------------
  ipcMain.handle("settings:get", () => getSettings());
  ipcMain.handle("settings:set", (_e, patch: Partial<Settings>) => {
    const clean: Partial<Settings> = {};
    if (typeof patch?.downloadDir === "string" && patch.downloadDir) clean.downloadDir = patch.downloadDir;
    if (typeof patch?.cookiesFile === "string") clean.cookiesFile = patch.cookiesFile;
    if (typeof patch?.cookiesFromBrowser === "string") clean.cookiesFromBrowser = patch.cookiesFromBrowser;
    if (typeof patch?.ai33ApiKey === "string") clean.ai33ApiKey = patch.ai33ApiKey.trim();
    if (patch?.parallelDownloads !== undefined) clean.parallelDownloads = clampParallel(patch.parallelDownloads);
    const next = setSettings(clean);
    if (clean.parallelDownloads !== undefined) parallelChanged();
    return next;
  });
  ipcMain.handle("settings:chooseDownloadDir", async (e) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(target(e)!, {
      title: "Choose a download folder",
      defaultPath: getSettings().downloadDir,
      properties: ["openDirectory", "createDirectory"],
    });
    if (canceled || !filePaths[0]) return null;
    setSettings({ downloadDir: filePaths[0] });
    return filePaths[0];
  });
  ipcMain.handle("settings:chooseCookiesFile", async (e) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(target(e)!, {
      title: "Choose a cookies.txt",
      filters: [{ name: "Cookies", extensions: ["txt"] }],
      properties: ["openFile"],
    });
    if (canceled || !filePaths[0]) return null;
    setSettings({ cookiesFile: filePaths[0] });
    return filePaths[0];
  });

  // -- yt-dlp maintenance ------------------------------------------------------
  ipcMain.handle("ytdlp:status", () => ytdlpStatus());
  ipcMain.handle("ytdlp:update", (e) =>
    updateYtdlp((p) => {
      const win = target(e);
      if (win && !win.isDestroyed()) win.webContents.send("ytdlp:updateProgress", p);
    }),
  );
}
