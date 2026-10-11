import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanError,
  explain,
  formatSelector,
  humanSpeed,
  isGated,
  isSupportedUrl,
  isYouTubeUrl,
  json3ToLines,
  json3ToText,
  linesWithTimestamps,
  parseProgressLine,
  siteArgs,
  siteOf,
} from "./ytdlp-core.ts";

describe("isYouTubeUrl", () => {
  it("accepts the common hosts", () => {
    assert.equal(isYouTubeUrl("https://www.youtube.com/watch?v=abc"), true);
    assert.equal(isYouTubeUrl("https://youtu.be/abc"), true);
    assert.equal(isYouTubeUrl("https://m.youtube.com/watch?v=abc"), true);
    assert.equal(isYouTubeUrl("https://music.youtube.com/watch?v=abc"), true);
    assert.equal(isYouTubeUrl("  https://youtube.com/shorts/abc  "), true);
  });
  it("rejects everything else", () => {
    assert.equal(isYouTubeUrl("https://vimeo.com/123"), false);
    assert.equal(isYouTubeUrl("not a url"), false);
    assert.equal(isYouTubeUrl(""), false);
  });
});

describe("siteOf", () => {
  it("recognises Facebook links", () => {
    assert.equal(siteOf("https://www.facebook.com/reel/1439268481470581"), "facebook");
    assert.equal(siteOf("https://m.facebook.com/watch/?v=1439268481470581&_rdr"), "facebook");
    assert.equal(siteOf("https://web.facebook.com/cnn/videos/10155529876156509/"), "facebook");
    assert.equal(siteOf("https://fb.watch/abc123/"), "facebook");
    assert.equal(isYouTubeUrl("https://www.facebook.com/reel/1"), false);
    assert.equal(isSupportedUrl("https://www.facebook.com/reel/1"), true);
  });
  it("is not fooled by lookalike hosts", () => {
    assert.equal(siteOf("https://notfacebook.com/reel/1"), null);
    assert.equal(siteOf("https://facebook.com.evil.example/reel/1"), null);
    assert.equal(isSupportedUrl("https://vimeo.com/123"), false);
  });
});

describe("siteArgs", () => {
  it("adds nothing for YouTube", () => {
    assert.deepEqual(siteArgs("https://youtu.be/abc"), []);
  });
  it("strips Facebook's stats prefix and page suffix from titles", () => {
    const [flag, field, pattern, replacement] = siteArgs("https://www.facebook.com/reel/1");
    assert.equal(flag, "--replace-in-metadata");
    assert.equal(field, "title");
    // Same syntax in Python's re and JS for this pattern.
    const clean = (t: string) => t.replace(new RegExp(pattern), replacement.replace("\\1", "$1"));
    assert.equal(clean("179K views · 4.1K reactions | Real title | Some Page"), "Real title");
    assert.equal(clean("9 views · 1 reactions | A | B | Some Page"), "A | B");
    assert.equal(clean("Plain title | with a pipe"), "Plain title | with a pipe");
  });
});

describe("formatSelector", () => {
  it("audio", () => {
    assert.deepEqual(formatSelector("audio"), { format: "ba[ext=m4a]/ba/b", audioOnly: true });
  });
  it("best", () => {
    assert.deepEqual(formatSelector("best"), { format: "bv*+ba/b", audioOnly: false });
  });
  it("explicit height", () => {
    assert.deepEqual(formatSelector("1080"), {
      format: "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b",
      audioOnly: false,
    });
  });
  it("garbage falls back to best", () => {
    assert.deepEqual(formatSelector("wat"), { format: "bv*+ba/b", audioOnly: false });
  });
});

describe("humanSpeed", () => {
  it("scales units", () => {
    assert.equal(humanSpeed(null), null);
    assert.equal(humanSpeed(0), null);
    assert.equal(humanSpeed(512), "512 B/s");
    assert.equal(humanSpeed(1048576), "1.0 MB/s");
    assert.equal(humanSpeed(15 * 1048576), "15 MB/s");
  });
});

describe("parseProgressLine", () => {
  it("parses a progress line", () => {
    assert.deepEqual(parseProgressLine("PROG|50|100|NA|1048576|12"), {
      kind: "progress",
      percent: 50,
      speed: "1.0 MB/s",
      eta: 12,
    });
  });
  it("falls back to the estimate when total is unknown", () => {
    assert.deepEqual(parseProgressLine("PROG|25|NA|200|NA|NA"), {
      kind: "progress",
      percent: 12.5,
      speed: null,
      eta: null,
    });
  });
  it("leaves percent null when nothing is known", () => {
    assert.deepEqual(parseProgressLine("PROG|NA|NA|NA|NA|NA"), {
      kind: "progress",
      percent: null,
      speed: null,
      eta: null,
    });
  });
  it("detects the merge phase", () => {
    assert.deepEqual(parseProgressLine('[Merger] Merging formats into "x.mp4"'), { kind: "merging" });
    assert.deepEqual(parseProgressLine("[ExtractAudio] Destination: x.m4a"), { kind: "merging" });
  });
  it("ignores noise", () => {
    assert.equal(parseProgressLine("[youtube] abc: Downloading webpage"), null);
  });
});

describe("cleanError", () => {
  it("surfaces the first ERROR line without the prefix", () => {
    const stderr = "WARNING: something\nERROR: [youtube] abc: Video unavailable\nmore";
    assert.equal(cleanError(stderr), "[youtube] abc: Video unavailable");
  });
  it("falls back to the last line", () => {
    assert.equal(cleanError("a\nb\n\n"), "b");
    assert.equal(cleanError(""), "");
  });
});

describe("isGated / explain", () => {
  it("recognises gate errors", () => {
    assert.equal(isGated("HTTP Error 403: Forbidden"), true);
    assert.equal(isGated("Sign in to confirm you're not a bot"), true);
    assert.equal(isGated("Video unavailable"), false);
  });
  it("explains common failures", () => {
    assert.match(explain("This video is DRM protected"), /DRM/);
    assert.match(explain("HTTP Error 403: Forbidden"), /Update yt-dlp/);
    assert.match(explain("Sign in to confirm you're not a bot"), /cookies/i);
    assert.equal(
      explain("[facebook] 1: This video is only available for registered users. Use --cookies-from-browser or --cookies for the authentication."),
      "[facebook] 1: This video is only available for registered users — this video needs a signed-in session. Set a cookies source in Settings.",
    );
    assert.equal(explain("plain"), "plain");
  });
});

describe("json3ToText", () => {
  it("joins segments and drops empty events", () => {
    const raw = JSON.stringify({
      events: [
        { tStartMs: 0, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
        { tStartMs: 500, segs: [{ utf8: "\n" }] },
        { tStartMs: 900 },
        { tStartMs: 1000, segs: [{ utf8: "second   line" }] },
      ],
    });
    assert.equal(json3ToText(raw), "Hello world\nsecond line");
  });
  it("handles a file with no events", () => {
    assert.equal(json3ToText("{}"), "");
  });
});

describe("linesWithTimestamps", () => {
  it("prefixes each line with its start time", () => {
    const lines = json3ToLines(
      JSON.stringify({
        events: [
          { tStartMs: 0, segs: [{ utf8: "first" }] },
          { tStartMs: 65500, segs: [{ utf8: "second" }] },
          { tStartMs: 3600000, segs: [{ utf8: "third" }] },
        ],
      }),
    );
    assert.equal(linesWithTimestamps(lines), "[0:00] first\n[1:06] second\n[1:00:00] third");
  });
});
