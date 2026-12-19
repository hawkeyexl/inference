/**
 * Downloading speech weights (ADR 01021): pinned, checked, and never mistaken
 * for present while partial.
 *
 * The fetch is the one double — it stands in for a Hugging Face or GitHub
 * download. Files, hashes and renames are real, in a temp directory.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InferenceError } from "../../src/index.js";
import {
  ensureSpeechFiles,
  resetSpeechDownloads,
  SPEECH_FILES,
  type SpeechFile,
} from "../../src/speech/models.js";

const BODY = Buffer.from("weights");
const FILE: SpeechFile = {
  path: "test/model.onnx",
  url: "https://example.test/model.onnx",
  sha256: createHash("sha256").update(BODY).digest("hex"),
  size: BODY.length,
};

function dir(): string {
  return mkdtempSync(join(tmpdir(), "inference-speech-"));
}

function fakeFetch(body: Buffer = BODY): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const fn = ((url: string) => {
    calls.push(String(url));
    return Promise.resolve(new Response(body, { status: 200 }));
  }) as unknown as typeof fetch & { calls: string[] };
  fn.calls = calls;
  return fn;
}

afterEach(() => {
  resetSpeechDownloads();
  vi.restoreAllMocks();
});

describe("downloading speech files", () => {
  it("downloads a missing file into its path under the directory", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = dir();
    const fetchFn = fakeFetch();
    const [path] = await ensureSpeechFiles([FILE], { directory, fetchFn, env: {} });
    expect(path).toBe(join(directory, "test", "model.onnx"));
    expect(readFileSync(path!)).toEqual(BODY);
    expect(fetchFn.calls).toEqual([FILE.url]);
  });

  it("doesn't fetch a file that's already there", async () => {
    const directory = dir();
    mkdirSync(join(directory, "test"), { recursive: true });
    writeFileSync(join(directory, "test", "model.onnx"), BODY);
    const fetchFn = fakeFetch();
    await ensureSpeechFiles([FILE], { directory, fetchFn, env: {} });
    expect(fetchFn.calls).toEqual([]);
  });

  it("treats a leftover .part file as missing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = dir();
    mkdirSync(join(directory, "test"), { recursive: true });
    writeFileSync(join(directory, "test", "model.onnx.part"), "half");
    const fetchFn = fakeFetch();
    await ensureSpeechFiles([FILE], { directory, fetchFn, env: {} });
    expect(fetchFn.calls).toHaveLength(1);
    expect(existsSync(join(directory, "test", "model.onnx.part"))).toBe(false);
  });

  it("rejects a download whose hash doesn't match, and keeps nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = dir();
    const err = await ensureSpeechFiles([FILE], { directory, fetchFn: fakeFetch(Buffer.from("tampered")), env: {} }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InferenceError);
    expect((err as Error).message).toMatch(/SHA-256/);
    expect(readdirSync(join(directory, "test"))).toEqual([]);
  });

  it("reports an HTTP failure with the URL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchFn = (() => Promise.resolve(new Response("nope", { status: 404 }))) as unknown as typeof fetch;
    await expect(ensureSpeechFiles([FILE], { directory: dir(), fetchFn, env: {} })).rejects.toThrow(
      /404.*example\.test|example\.test.*404/,
    );
  });

  it("refuses to download under INFERENCE_NO_AUTO_INSTALL, naming what's missing", async () => {
    const fetchFn = fakeFetch();
    const err = await ensureSpeechFiles([FILE], {
      directory: dir(),
      fetchFn,
      env: { INFERENCE_NO_AUTO_INSTALL: "1" },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InferenceError);
    expect((err as Error).message).toContain("INFERENCE_NO_AUTO_INSTALL");
    expect((err as Error).message).toContain("test/model.onnx");
    expect(fetchFn.calls).toEqual([]);
  });

  it("fetches once when two callers ask at the same time", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = dir();
    const fetchFn = fakeFetch();
    await Promise.all([
      ensureSpeechFiles([FILE], { directory, fetchFn, env: {} }),
      ensureSpeechFiles([FILE], { directory, fetchFn, env: {} }),
    ]);
    expect(fetchFn.calls).toHaveLength(1);
  });

  it("waits for another process that holds the file's lock, and doesn't fetch what it wrote", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = dir();
    mkdirSync(join(directory, "test"), { recursive: true });
    const lock = join(directory, "test", "model.onnx.lock");
    writeFileSync(lock, String(process.pid));
    const fetchFn = fakeFetch();
    const pending = ensureSpeechFiles([FILE], { directory, fetchFn, env: {} });
    await new Promise((r) => setTimeout(r, 300));
    expect(fetchFn.calls).toEqual([]);
    writeFileSync(join(directory, "test", "model.onnx"), BODY);
    await pending;
    expect(fetchFn.calls).toEqual([]);
  });

  it("warns once before downloading, with the size", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await ensureSpeechFiles([FILE], { directory: dir(), fetchFn: fakeFetch(), env: {} });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/download/i);
  });
});

describe("the catalog", () => {
  it("pins every file to an immutable revision and a SHA-256", () => {
    for (const f of Object.values(SPEECH_FILES)) {
      expect(f.url).toMatch(/\/(resolve|raw\.githubusercontent\.com\/.+)\/[0-9a-f]{40}\//);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(f.size).toBeGreaterThan(0);
    }
  });
});
