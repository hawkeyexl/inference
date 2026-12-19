/**
 * Speech weights (ADR 01021): each file pinned to an immutable revision and a
 * SHA-256, downloaded on first use into `<models>/speech/`.
 *
 * A download lands in `<file>.part` and is renamed only after its hash
 * matches, so a file that exists is a file that is complete — the same rule
 * ADR 01003 set for GGUF weights.
 */
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { InferenceError } from "../types.js";
import { defaultLlamaModelsDirectory } from "../providers/llama-models.js";
import { withDirLock } from "../providers/llama-install.js";

/** Kokoro's model is 326 MB; allow a slow link, as GGUF downloads do. */
const DOWNLOAD_WAIT_MS = 2 * 60 * 60 * 1000;
const DOWNLOAD_STALE_MS = 6 * 60 * 60 * 1000;

export interface SpeechFile {
  /** Where it lives under the speech directory. */
  path: string;
  url: string;
  sha256: string;
  size: number;
}

const KOKORO = "https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0/resolve/f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b";
const KOKORO_INT8 =
  "https://huggingface.co/csukuangfj/kokoro-int8-multi-lang-v1_0/resolve/57adb37fc0e8d4bd430cfc1b8f8c2294945b9af2";
const MISAKI = "https://raw.githubusercontent.com/hexgrad/misaki/fba1236595f2d2bf21d414ba6e57d25256afada3/misaki/data";
const G2P =
  "https://huggingface.co/OpenVoiceOS-Model-Exports/g2p-mbyt5-12l-ipa-childes-espeak-onnx/resolve/22dfccadc63a60c6d5150493a43627f495a36407";

/** Every file speech can need. Kokoro v1.0 (Apache-2.0), Misaki's US dictionaries (Apache-2.0), ByT5 G2P (Apache-2.0). */
export const SPEECH_FILES = {
  kokoroModel: {
    path: "kokoro-v1.0/model.onnx",
    url: `${KOKORO}/model.onnx`,
    sha256: "b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11",
    size: 325_560_556,
  },
  kokoroInt8Model: {
    path: "kokoro-v1.0/model.int8.onnx",
    url: `${KOKORO_INT8}/model.int8.onnx`,
    sha256: "75635ea3b85a32d00094dcdd61a258aba87c160f7c264c304a7b3ae9d734195e",
    size: 114_202_993,
  },
  kokoroVoices: {
    path: "kokoro-v1.0/voices.bin",
    url: `${KOKORO}/voices.bin`,
    sha256: "1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29",
    size: 28_200_960,
  },
  kokoroTokens: {
    path: "kokoro-v1.0/tokens.txt",
    url: `${KOKORO}/tokens.txt`,
    sha256: "6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425",
    size: 687,
  },
  misakiGold: {
    path: "misaki/us_gold.json",
    url: `${MISAKI}/us_gold.json`,
    sha256: "dc414872a49a28ae6c141463d502fd945f3b2fde040484fdc47d00cc4612686f",
    size: 3_000_469,
  },
  misakiSilver: {
    path: "misaki/us_silver.json",
    url: `${MISAKI}/us_silver.json`,
    sha256: "de8f67be911bb6c659187b4a65fd966b6a30e56350e0f790d763210b053ac475",
    size: 3_099_517,
  },
  g2p: {
    path: "g2p-mbyt5/model.onnx",
    url: `${G2P}/fdemelo_g2p-mbyt5-12l-ipa-childes-espeak.onnx`,
    sha256: "67f7dd6fed1742193e475a2fe9d060df315d9a6f434b966b15aec69fc2ed966c",
    size: 48_326_712,
  },
} as const satisfies Record<string, SpeechFile>;

export function defaultSpeechDirectory(): string {
  return join(defaultLlamaModelsDirectory(), "speech");
}

export interface SpeechDownloadOptions {
  directory?: string;
  /** Injected for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
}

const inFlight = new Map<string, Promise<void>>();
let warned = false;

/** Test seam. */
export function resetSpeechDownloads(): void {
  inFlight.clear();
  warned = false;
}

const mb = (n: number): string => `${Math.round(n / 1e6)} MB`;

/** Download whichever of `files` are missing; returns their local paths in order. */
export async function ensureSpeechFiles(
  files: readonly SpeechFile[],
  options: SpeechDownloadOptions = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const directory = options.directory ?? defaultSpeechDirectory();
  const paths = files.map((f) => join(directory, ...f.path.split("/")));
  const missing = files.filter((_, i) => !existsSync(paths[i]!));
  if (missing.length === 0) return paths;

  if ((env["INFERENCE_NO_AUTO_INSTALL"] ?? "") !== "") {
    throw new InferenceError(
      `Speech needs ${missing.map((f) => f.path).join(", ")} in ${directory}, and ` +
        `INFERENCE_NO_AUTO_INSTALL is set. Unset it to allow the download, or turn speech off.`,
    );
  }
  if (!warned) {
    warned = true;
    console.warn(
      `inference: downloading speech models (${mb(missing.reduce((n, f) => n + f.size, 0))}) into ` +
        `${directory}. This is a one-time download; set INFERENCE_NO_AUTO_INSTALL=1 to refuse it.`,
    );
  }
  const fetchFn = options.fetchFn ?? fetch;
  await Promise.all(
    missing.map((f) => {
      const dest = join(directory, ...f.path.split("/"));
      let p = inFlight.get(dest);
      if (!p) {
        p = downloadLocked(f, dest, fetchFn).finally(() => inFlight.delete(dest));
        inFlight.set(dest, p);
      }
      return p;
    }),
  );
  return paths;
}

/** One process per file: two writing one `.part` corrupt each other's download. */
async function downloadLocked(file: SpeechFile, dest: string, fetchFn: typeof fetch): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true });
  await withDirLock(
    dirname(dest),
    async () => {
      if (!existsSync(dest)) await download(file, dest, fetchFn);
    },
    {
      name: `${basename(dest)}.lock`,
      isDone: () => existsSync(dest),
      what: `download ${file.path}`,
      waitMs: DOWNLOAD_WAIT_MS,
      staleMs: DOWNLOAD_STALE_MS,
    },
  );
}

async function download(file: SpeechFile, dest: string, fetchFn: typeof fetch): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  rmSync(part, { force: true });
  let res: Response;
  try {
    res = await fetchFn(file.url);
  } catch (e) {
    throw new InferenceError(`Couldn't download ${file.url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok || !res.body) {
    throw new InferenceError(`Downloading ${file.url} failed: HTTP ${res.status}.`);
  }
  const hash = createHash("sha256");
  const body = Readable.fromWeb(res.body as WebReadableStream<Uint8Array>);
  body.on("data", (chunk: Buffer) => hash.update(chunk));
  try {
    await pipeline(body, createWriteStream(part));
  } catch (e) {
    rmSync(part, { force: true });
    throw new InferenceError(`Downloading ${file.url} was interrupted: ${e instanceof Error ? e.message : String(e)}`);
  }
  const digest = hash.digest("hex");
  if (digest !== file.sha256) {
    rmSync(part, { force: true });
    throw new InferenceError(
      `${file.url} didn't match its pinned SHA-256 (expected ${file.sha256}, got ${digest}). Nothing was kept.`,
    );
  }
  renameSync(part, dest);
}
