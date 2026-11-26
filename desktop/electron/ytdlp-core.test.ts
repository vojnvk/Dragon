import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanError,
  cuesToLines,
  explain,
  formatSelector,
  humanSpeed,
  clampParallel,
  cooldownMs,
  extractUrls,
  isGated,
  isRateLimited,
  isSupportedUrl,
  isYouTubeUrl,
  json3ToLines,
  json3ToText,
  languageName,
  linesWithTimestamps,
  parseProgressLine,
  scribeToLines,
  siteArgs,
  siteOf,
  speechCredits,
  startGapMs,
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
      title: null,
    });
  });
  it("falls back to the estimate when total is unknown", () => {
    assert.deepEqual(parseProgressLine("PROG|25|NA|200|NA|NA"), {
      kind: "progress",
      percent: 12.5,
      speed: null,
      eta: null,
      title: null,
    });
  });
  it("leaves percent null when nothing is known", () => {
    assert.deepEqual(parseProgressLine("PROG|NA|NA|NA|NA|NA"), {
      kind: "progress",
      percent: null,
      speed: null,
      eta: null,
      title: null,
    });
  });
  it("reads the title, pipes and all", () => {
    const line = parseProgressLine("PROG|1|2|NA|NA|NA|Song | Live at Wembley");
    assert.equal(line?.kind === "progress" && line.title, "Song | Live at Wembley");
    const missing = parseProgressLine("PROG|1|2|NA|NA|NA|NA");
    assert.equal(missing?.kind === "progress" && missing.title, null);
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

describe("cuesToLines", () => {
  it("reads SRT, joining a cue's rows", () => {
    const srt = "1\n00:00:00,000 --> 00:00:04,076\nfirst row\nsecond row\n\n2\n00:01:05,500 --> 00:01:08,000\nnext cue\n";
    assert.deepEqual(cuesToLines(srt), [
      { start: 0, text: "first row second row" },
      { start: 65.5, text: "next cue" },
    ]);
  });
  it("reads WebVTT, skipping the header and dropping tags", () => {
    const vtt = "﻿WEBVTT\r\nKind: captions\r\n\r\nNOTE made up\r\n\r\n00:02.500 --> 00:04.000 align:start\r\n<c.yellow>hello</c> <i>there</i>\r\n\r\n01:00:00.000 --> 01:00:01.000\r\nan hour in\r\n";
    assert.deepEqual(cuesToLines(vtt), [
      { start: 2.5, text: "hello there" },
      { start: 3600, text: "an hour in" },
    ]);
  });
  it("returns nothing for a file with no cues", () => {
    assert.deepEqual(cuesToLines(""), []);
    assert.deepEqual(cuesToLines("WEBVTT\n"), []);
  });
});

describe("scribeToLines", () => {
  // Words separated by explicit spacing entries, 0.4 s each, as Scribe sends them.
  const scribe = (sentence: string, startAt = 0, extra: object[] = []) => {
    const words: object[] = [];
    sentence.split(" ").forEach((text, i) => {
      if (i > 0) words.push({ text: " ", type: "spacing", start: startAt + i * 0.5 - 0.1, end: startAt + i * 0.5 });
      words.push({ text, type: "word", start: startAt + i * 0.5, end: startAt + i * 0.5 + 0.4 });
    });
    return { language_code: "eng", words: [...words, ...extra] };
  };

  it("makes one line per sentence, timed by its first word", () => {
    const raw = JSON.stringify([scribe("One two three. Four five! Six?")]);
    assert.deepEqual(scribeToLines(raw), [
      { start: 0, text: "One two three." },
      { start: 1.5, text: "Four five!" },
      { start: 2.5, text: "Six?" },
    ]);
  });
  it("accepts a bare object as well as a list", () => {
    assert.equal(scribeToLines(JSON.stringify(scribe("Just one."))).length, 1);
  });
  it("does not break after a full stop that is followed by lower case", () => {
    const lines = scribeToLines(JSON.stringify(scribe("Dne 22. června 1941 začala tzv. druhá fáze. Pak ticho.")));
    assert.deepEqual(
      lines.map((l) => l.text),
      ["Dne 22. června 1941 začala tzv. druhá fáze.", "Pak ticho."],
    );
  });
  it("starts a new line after a long pause", () => {
    const raw = JSON.stringify({ words: [...scribe("no stop here").words, ...scribe("later on", 20).words] });
    assert.deepEqual(scribeToLines(raw), [
      { start: 0, text: "no stop here" },
      { start: 20, text: "later on" },
    ]);
  });
  it("cuts a sentence that never ends at a comma", () => {
    const run = Array.from({ length: 80 }, (_, i) => (i % 10 === 9 ? "word," : "word")).join(" ");
    const lines = scribeToLines(JSON.stringify(scribe(run)));
    assert.ok(lines.length > 1);
    assert.ok(lines.every((l) => l.text.length <= 300));
    assert.ok(lines[0].text.endsWith(","));
  });
  it("leaves out audio events and keeps unspaced scripts unspaced", () => {
    const withEvent = scribe("Hello there.", 0, [{ text: "(laughter)", type: "audio_event", start: 2, end: 3 }]);
    assert.deepEqual(scribeToLines(JSON.stringify(withEvent)), [{ start: 0, text: "Hello there." }]);

    const unspaced = {
      words: [
        { text: "你", type: "word", start: 0, end: 0.2 },
        { text: "好", type: "word", start: 0.2, end: 0.4 },
        { text: " ", type: "spacing", start: 0.4, end: 0.5 },
        { text: "世界。", type: "word", start: 0.5, end: 0.9 },
      ],
    };
    assert.deepEqual(scribeToLines(JSON.stringify(unspaced)), [{ start: 0, text: "你好 世界。" }]);
  });
  it("returns nothing when there are no words", () => {
    assert.deepEqual(scribeToLines("[]"), []);
    assert.deepEqual(scribeToLines(JSON.stringify([{ text: "", words: [] }])), []);
  });
});

describe("speechCredits", () => {
  it("charges 2 credits per started 0.8 s", () => {
    // What AI33 really took for a 12.006 s clip.
    assert.equal(speechCredits(12.006485), 32);
    assert.equal(speechCredits(0.8), 2);
    assert.equal(speechCredits(60), 150);
  });
  it("has no estimate without a length", () => {
    assert.equal(speechCredits(null), null);
    assert.equal(speechCredits(0), null);
  });
});

describe("languageName", () => {
  it("names a locale by its language", () => {
    assert.equal(languageName("vi_VN"), "Vietnamese");
    assert.equal(languageName("en-US"), "English");
    assert.equal(languageName("cs"), "Czech");
  });
  it("hands back what it cannot name", () => {
    assert.equal(languageName("live_chat"), "live_chat");
  });
});

describe("rate limiting", () => {
  it("recognises the site asking us to slow down", () => {
    assert.equal(isRateLimited("HTTP Error 429: Too Many Requests"), true);
    assert.equal(isRateLimited("Sign in to confirm you’re not a bot"), true);
    assert.equal(isRateLimited("This content isn't available, try again later."), true);
    assert.equal(isRateLimited("Video unavailable"), false);
    assert.equal(isRateLimited("HTTP Error 403: Forbidden"), false);
  });
  it("spaces starts 2.5 to 6.5 seconds apart", () => {
    assert.equal(startGapMs(0), 2_500);
    assert.equal(startGapMs(1), 6_500);
  });
  it("backs off exponentially", () => {
    assert.equal(cooldownMs(1, 0), 60_000);
    assert.equal(cooldownMs(2, 0), 120_000);
    assert.equal(cooldownMs(3, 1), 260_000);
  });
  it("keeps the parallel setting in range", () => {
    assert.equal(clampParallel(4), 4);
    assert.equal(clampParallel(0), 1);
    assert.equal(clampParallel(99), 6);
    assert.equal(clampParallel("3"), 3);
    assert.equal(clampParallel(undefined), 3);
  });
});

describe("extractUrls", () => {
  it("pulls every supported link out of pasted text", () => {
    const text = `https://youtu.be/a
https://vimeo.com/1, https://www.facebook.com/reel/2  https://youtu.be/a
see https://www.youtube.com/watch?v=b;`;
    assert.deepEqual(extractUrls(text), [
      "https://youtu.be/a",
      "https://www.facebook.com/reel/2",
      "https://www.youtube.com/watch?v=b",
    ]);
  });
});
