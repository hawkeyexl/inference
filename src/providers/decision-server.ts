/**
 * The System One wire format, and the `decision` provider that speaks it to a
 * local or self-hosted decision server (ADR 01020).
 *
 * TypeSafe's System One API (ADR 01015) is no longer one company's API. Every
 * runtime NVIDIA lists for Nemotron 3.5 Decision answers the same request at
 * the same path: llama.cpp's llama-server, Ollama, vLLM, SGLang and
 * `transformers serve` all take `POST /v1/systemone` with a `state` and
 * `questions`, and return `answers` with a probability per option. A local
 * decision model is therefore a server, not a GGUF this library loads in its
 * own worker: Nemotron reads its input with bidirectional attention and scores
 * its options at a mask token, which node-llama-cpp does not expose.
 *
 * The request mapping and the response reading live here, and `jev.ts` uses
 * them too, so the hosted and the local decision provider read the same wire
 * format in one place.
 */
import { InferenceError } from "../types.js";
import { normalizeDecision, validateDecideRequest } from "./decide.js";
import type { DecideAnswer, DecideRequest, DecideResponse, DecisionProvider } from "./decide.js";
import type { CompleteJSONRequest, CompleteJSONResponse, TokenUsage } from "./types.js";

/**
 * Ollama's address. Ollama is the shortest way to a local Nemotron: one pull,
 * no conversion, and a server that is already running on most machines that
 * have it. llama-server listens on 8080, vLLM on 8000 and SGLang on 30000.
 */
export const DEFAULT_DECISION_BASE_URL = "http://127.0.0.1:11434";

/**
 * NVIDIA Nemotron 3.5 Decision, 8B, NVFP4, as Ollama's library tags it. A
 * pinned tag rather than the bare name, because the model name is cache-key
 * material and a moving tag would let two sets of weights share a key.
 */
export const NEMOTRON_DECISION_MODEL = "nemotron-3.5-decision:8b-gguf-nvfp4";

/**
 * Tokens for the state plus the longest question. Nemotron reads up to 131072
 * per question, but the server decides how much context it allocates, and
 * NVIDIA's own vLLM and SGLang commands start it with 32768. This stays inside
 * that, with room for the template; raise it with `stateLimit` to match a
 * server started with more.
 */
export const DEFAULT_DECISION_STATE_LIMIT = 32_000;

/** Generous, because the first request after a start loads the weights. */
const DEFAULT_TIMEOUT_MS = 120_000;

/** The body `POST /v1/systemone` takes, for a choice question. */
export interface SystemOneRequest {
  model: string;
  state: DecideRequest["state"];
  questions: Record<
    string,
    { type: "choice"; instructions: string; criteria: Record<string, string> }
  >;
}

/**
 * Map a decision request onto the wire. ADR 01013 copied the request shape
 * from this API, so it is one-to-one: only `model` is added. Nothing else is
 * sent, because llama-server rejects unknown fields for Nemotron.
 */
export function toSystemOneRequest(model: string, req: DecideRequest): SystemOneRequest {
  const questions: SystemOneRequest["questions"] = {};
  for (const [id, q] of Object.entries(req.questions)) {
    questions[id] = {
      type: "choice",
      instructions: q.instructions,
      criteria: { ...q.criteria },
    };
  }
  return { model, state: req.state, questions };
}

/**
 * Read a 200 body into answers. The server's own `choice` and `confidence` are
 * not used: llama-server's confidence is a margin, Jev's is the choice's
 * probability, and the shared rule derives both from the probabilities so
 * they mean the same on every provider. `who` names the server in errors.
 */
export function fromSystemOneResponse(
  body: unknown,
  req: DecideRequest,
  who: string,
): DecideResponse {
  const unreadable = (why: string): InferenceError =>
    new InferenceError(`${who} returned a response this library cannot read: ${why}.`);
  const answersIn = asRecord(asRecord(body)?.["answers"]);
  if (!answersIn) throw unreadable("it has no answers");
  const answers: Record<string, DecideAnswer> = {};
  for (const [id, question] of Object.entries(req.questions)) {
    const answer = asRecord(answersIn[id]);
    if (!answer) throw unreadable(`it has no answer for question "${id}"`);
    // A server that leaves `type` out is still answering the choice it was
    // asked; one that names another type is not.
    if (answer["type"] !== undefined && answer["type"] !== "choice") {
      throw unreadable(`the answer to "${id}" is not a choice`);
    }
    const probabilities = asRecord(answer["probabilities"]);
    if (!probabilities) throw unreadable(`the answer to "${id}" has no probabilities`);
    answers[id] = normalizeDecision(
      Object.keys(question.criteria),
      probabilities as Record<string, number>,
    );
  }
  const usage = usageOf(asRecord(asRecord(body)?.["usage"]));
  return usage ? { answers, usage } : { answers };
}

/** Parse a body as JSON, or say whose body could not be read. */
export function parseSystemOneBody(text: string, who: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InferenceError(
      `${who} returned a response this library cannot read: the body is not JSON.`,
    );
  }
}

/** The server's explanation from an error body, or the start of the body. */
export function systemOneErrorDetail(text: string): string {
  try {
    const body = asRecord(JSON.parse(text) as unknown);
    const error = body?.["error"];
    const candidates = [
      error,
      asRecord(error)?.["message"],
      body?.["message"],
      body?.["detail"],
    ];
    const found = candidates.find((c): c is string => typeof c === "string" && c !== "");
    return found ?? "";
  } catch {
    return text.trim().slice(0, 200);
  }
}

function usageOf(usage: Record<string, unknown> | undefined): TokenUsage | undefined {
  const input = usage?.["input_tokens"];
  const output = usage?.["output_tokens"];
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  return { inputTokens: input, outputTokens: output };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface DecisionServerProviderOptions {
  /** Default `http://127.0.0.1:11434`, Ollama's address. */
  baseUrl?: string;
  /**
   * Env var NAME holding a bearer key, for a server started with one (vLLM's
   * `--api-key`, say). Unset sends no key: a local server takes none.
   */
  apiKeyEnv?: string;
  /** Per-request timeout. Default 120000. */
  timeoutMs?: number;
  /** What `stateLimit()` reports. Default 32000. */
  stateLimit?: number;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * A decision provider over any server that answers `POST /v1/systemone`.
 * Like `jev`, it decides and does nothing else: `completeJSON` refuses, and
 * detection never picks it.
 */
export class DecisionServerProvider implements DecisionProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly apiKeyEnv: string | undefined;
  private readonly timeoutMs: number;
  private readonly limit: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly model: string,
    options: DecisionServerProviderOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_DECISION_BASE_URL).replace(/\/$/, "");
    this.apiKeyEnv = options.apiKeyEnv;
    if (options.apiKeyEnv !== undefined) {
      const key = process.env[options.apiKeyEnv];
      if (!key) {
        throw new InferenceError(
          `The decision provider needs ${options.apiKeyEnv} set, because apiKeyEnv names it. ` +
            `A local server takes no key: leave apiKeyEnv unset unless the server was ` +
            `started with one.`,
        );
      }
      this.apiKey = key;
    }
    const limit = options.stateLimit ?? DEFAULT_DECISION_STATE_LIMIT;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new InferenceError(
        `decision stateLimit must be a positive whole number of tokens, got ${String(limit)}.`,
      );
    }
    this.limit = limit;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? fetch;
  }

  provider(): string {
    return "decision";
  }

  modelName(): string {
    return this.model;
  }

  completeJSON(_req: CompleteJSONRequest): Promise<CompleteJSONResponse> {
    return Promise.reject(
      new InferenceError(
        "The decision provider answers decisions only and cannot generate JSON. " +
          "Call decide() on it, or choose another provider for completeJSON.",
      ),
    );
  }

  stateLimit(): Promise<number> {
    return Promise.resolve(this.limit);
  }

  async decide(req: DecideRequest): Promise<DecideResponse> {
    validateDecideRequest(req);
    const text = await this.post(toSystemOneRequest(this.model, req));
    return fromSystemOneResponse(parseSystemOneBody(text, this.who()), req, this.who());
  }

  private who(): string {
    return `The decision server at ${this.baseUrl}`;
  }

  private async post(body: SystemOneRequest): Promise<string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey !== undefined) headers["authorization"] = `Bearer ${this.apiKey}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/systemone`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
        throw new InferenceError(
          `${this.who()} timed out after ${this.timeoutMs}ms. The first request after a ` +
            `start loads the model; raise timeoutMs if that is what took the time.`,
        );
      }
      throw new InferenceError(
        `No decision server answered at ${this.baseUrl} (${causeOf(e)}). Start one, for ` +
          `example \`ollama pull ${NEMOTRON_DECISION_MODEL}\` with Ollama running, or ` +
          `point baseUrl at llama-server, vLLM or SGLang serving a decision model.`,
      );
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) throw this.httpError(response.status, text);
    return text;
  }

  private httpError(status: number, text: string): InferenceError {
    const detail = systemOneErrorDetail(text);
    const suffix = detail ? `: ${detail}` : "";
    switch (status) {
      case 400:
      case 422:
        return new InferenceError(
          `${this.who()} rejected the request as invalid (HTTP ${status})${suffix}`,
        );
      case 401:
      case 403:
        return new InferenceError(
          `${this.who()} refused the request (HTTP ${status}). If it was started with a key, ` +
            `name the variable holding it in apiKeyEnv` +
            (this.apiKeyEnv ? ` (now ${this.apiKeyEnv})` : "") +
            suffix,
        );
      case 404:
        return new InferenceError(
          `${this.who()} has no /v1/systemone endpoint, or does not serve model ` +
            `"${this.model}" (HTTP 404)${suffix}. It needs a runtime with decision-model ` +
            `support, and the model pulled or loaded under that name.`,
        );
      case 501:
        return new InferenceError(
          `${this.who()} is serving a model that is not a decision model (HTTP 501)${suffix}`,
        );
      default:
        return new InferenceError(`${this.who()} failed with HTTP ${status}${suffix}`);
    }
  }
}

/** Node's fetch hides the socket error in `cause`; that is the useful part. */
function causeOf(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: unknown }).code;
    return typeof code === "string" ? code : cause.message;
  }
  return e.message;
}
