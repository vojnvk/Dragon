import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, describe, it, mock } from "node:test";
import { credits, transcribe } from "./ai33.ts";

const dir = mkdtempSync(path.join(tmpdir(), "dragon-ai33-"));
const audio = path.join(dir, "Some title [abc].m4a");
writeFileSync(audio, "not really audio");
after(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

type Seen = { url: string; method: string; key: string | null; body: unknown };

/** Stand in for AI33: `answer` gets each request and says what comes back. */
function fakeAi33(answer: (req: Seen, nth: number) => { status?: number; json?: unknown; text?: string }): Seen[] {
  const seen: Seen[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const req: Seen = {
      url: String(input),
      method: init.method ?? "GET",
      key: new Headers(init.headers).get("xi-api-key"),
      body: init.body,
    };
    seen.push(req);
    const { status = 200, json, text } = answer(req, seen.filter((s) => s.url === req.url).length);
    return new Response(text ?? JSON.stringify(json ?? {}), { status });
  });
  return seen;
}

const word = (text: string, start: number) => ({ text, type: "word", start, end: start + 0.3 });
const space = { text: " ", type: "spacing" };
const SCRIBE = JSON.stringify([{ words: [word("Hello", 0.1), space, word("there.", 0.5), space, word("Bye.", 4)] }]);
const DONE = {
  status: "done",
  metadata: { json_url: "https://cdn.example/t.json", srt_url: "https://cdn.example/t.srt" },
};

describe("transcribe", () => {
  it("uploads, waits for the task, and reads the word timings", async () => {
    const seen = fakeAi33((req, nth) => {
      if (req.url.endsWith("/v1/task/speech-to-text")) {
        return { json: { success: true, task_id: "task-1", ec_remain_credits: 32 } };
      }
      // Not found yet, then in progress, then finished.
      if (req.url.endsWith("/v1/task/task-1")) {
        return nth === 1 ? { status: 404 } : nth === 2 ? { json: { status: "doing" } } : { json: DONE };
      }
      if (req.url === "https://cdn.example/t.json") return { text: SCRIBE };
      throw new Error(`unexpected ${req.url}`);
    });

    const stages: string[] = [];
    const result = await transcribe("key-123", audio, (s) => stages.push(s), 1);

    assert.deepEqual(result, {
      lines: [
        { start: 0.1, text: "Hello there." },
        { start: 4, text: "Bye." },
      ],
      creditsLeft: 32,
    });
    assert.deepEqual(stages, ["uploading", "transcribing"]);

    const upload = seen[0];
    assert.equal(upload.method, "POST");
    assert.equal(upload.key, "key-123");
    const form = upload.body as FormData;
    assert.equal(form.get("tag_audio_events"), "false");
    // The title never leaves the machine as a file name.
    assert.equal((form.get("file") as File).name, "audio.m4a");
    assert.equal(await (form.get("file") as File).text(), "not really audio");

    // The key goes to the API and nowhere else.
    assert.equal(seen.find((s) => s.url.startsWith("https://cdn.example"))?.key, null);
    assert.equal(seen.filter((s) => s.url.endsWith("/v1/task/task-1")).length, 3);
  });

  it("falls back to the SRT when the word timings are unusable", async () => {
    fakeAi33((req) => {
      if (req.url.endsWith("/v1/task/speech-to-text")) return { json: { success: true, task_id: "t" } };
      if (req.url.endsWith("/v1/task/t")) return { json: DONE };
      if (req.url.endsWith("t.json")) return { text: "<html>not json</html>" };
      return { text: "1\n00:00:01,000 --> 00:00:02,000\nfrom the srt\n" };
    });
    const result = await transcribe("key", audio, () => {}, 1);
    assert.deepEqual(result, { lines: [{ start: 1, text: "from the srt" }], creditsLeft: null });
  });

  it("says how much is left when the account cannot afford the job", async () => {
    fakeAi33((req) =>
      req.url.endsWith("/v1/credits")
        ? { json: { success: true, credits: 64 } }
        : { status: 400, json: { success: false, message: "Not enough credits" } },
    );
    await assert.rejects(transcribe("key", audio, () => {}, 1), /not have enough credits for this video \(64 left\)/);
  });

  it("reports a refused key", async () => {
    fakeAi33(() => ({ status: 401, json: { success: false, message: "Unauthorized or not enough credits" } }));
    await assert.rejects(transcribe("key", audio, () => {}, 1), /API key is wrong/);
  });

  it("passes on why a job failed", async () => {
    fakeAi33((req) =>
      req.url.endsWith("/v1/task/speech-to-text")
        ? { json: { success: true, task_id: "t" } }
        : { json: { status: "error", error_message: "file is not audio" } },
    );
    await assert.rejects(transcribe("key", audio, () => {}, 1), /could not transcribe this audio: file is not audio/);
  });

  it("says so when there was no speech", async () => {
    fakeAi33((req) => {
      if (req.url.endsWith("/v1/task/speech-to-text")) return { json: { success: true, task_id: "t" } };
      if (req.url.endsWith("/v1/task/t")) return { json: DONE };
      return { text: req.url.endsWith(".json") ? JSON.stringify([{ text: "", words: [] }]) : "" };
    });
    await assert.rejects(transcribe("key", audio, () => {}, 1), /no speech/);
  });

  it("refuses a key that cannot be sent as a header", async () => {
    const seen = fakeAi33(() => ({}));
    await assert.rejects(transcribe("klíč s mezerou", audio, () => {}, 1), /characters a key cannot contain/);
    assert.equal(seen.length, 0);
  });
});

describe("credits", () => {
  it("reads the balance", async () => {
    const seen = fakeAi33(() => ({ json: { success: true, credits: 1234 } }));
    assert.equal(await credits("key-123"), 1234);
    assert.equal(seen[0].url, "https://api.ai33.pro/v1/credits");
    assert.equal(seen[0].key, "key-123");
  });
  it("turns a dead connection into something readable", async () => {
    mock.method(globalThis, "fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await assert.rejects(credits("key"), /Could not reach AI33/);
  });
});
