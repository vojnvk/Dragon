import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DragonApi, Platform } from "../shared/api";

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

/**
 * Electron wraps whatever a handler throws as "Error invoking remote method
 * 'x': Error: …". Only the last part was written for the person reading it.
 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, ""));
  }
}

const api: DragonApi = {
  platform: process.platform as Platform,

  window: {
    minimize: () => ipcRenderer.send("window:minimize"),
    toggleMaximize: () => ipcRenderer.send("window:toggleMaximize"),
    close: () => ipcRenderer.send("window:close"),
    isMaximized: () => invoke("window:isMaximized"),
    onMaximized: (cb) => subscribe("window:maximized", cb),
  },

  info: (url) => invoke("info", url),

  download: {
    add: (reqs) => invoke("download:add", reqs),
    list: () => invoke("download:list"),
    cancel: (id) => invoke("download:cancel", id),
    cancelAll: () => invoke("download:cancelAll"),
    clear: () => invoke("download:clear"),
    onUpdate: (cb) => subscribe("download:update", cb),
  },

  saveThumbnail: (src, title) => invoke("thumb:save", src, title),

  transcript: (url, lang) => invoke("transcript", url, lang),

  speech: {
    transcribe: (url) => invoke("speech:transcribe", url),
    onStage: (cb) => subscribe("speech:stage", cb),
    credits: () => invoke("speech:credits"),
  },

  shell: {
    showItemInFolder: (filePath) => ipcRenderer.send("shell:showItemInFolder", filePath),
    openPath: (dir) => ipcRenderer.send("shell:openPath", dir),
    openExternal: (url) => ipcRenderer.send("shell:openExternal", url),
  },

  settings: {
    get: () => invoke("settings:get"),
    set: (patch) => invoke("settings:set", patch),
    chooseDownloadDir: () => invoke("settings:chooseDownloadDir"),
    chooseCookiesFile: () => invoke("settings:chooseCookiesFile"),
  },

  ytdlp: {
    status: () => invoke("ytdlp:status"),
    update: () => invoke("ytdlp:update"),
    onUpdateProgress: (cb) => subscribe("ytdlp:updateProgress", cb),
  },
};

contextBridge.exposeInMainWorld("dragon", api);
