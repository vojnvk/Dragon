/** Shared by main (validation) and renderer (paste detection). */
export type Site = "youtube" | "facebook";

export const SITE_NAMES: Record<Site, string> = { youtube: "YouTube", facebook: "Facebook" };

export function siteOf(raw: string): Site | null {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.replace(/^www\./, "").replace(/^m\./, "");
    if (
      host === "youtube.com" ||
      host === "youtu.be" ||
      host === "music.youtube.com" ||
      host === "youtube-nocookie.com"
    ) {
      return "youtube";
    }
    if (host === "facebook.com" || host.endsWith(".facebook.com") || host === "fb.watch") {
      return "facebook";
    }
    return null;
  } catch {
    return null;
  }
}

export function isYouTubeUrl(raw: string): boolean {
  return siteOf(raw) === "youtube";
}

export function isSupportedUrl(raw: string): boolean {
  return siteOf(raw) !== null;
}

/** Every supported link in a pasted blob (one per line, or separated by spaces/commas), deduplicated, in order. */
export function extractUrls(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s,;"'<>]+/gi) ?? [];
  return [...new Set(found.filter(isSupportedUrl))];
}
