/**
 * The `decision` provider: a local or self-hosted server that speaks the
 * System One API, such as llama.cpp's llama-server, Ollama, vLLM or SGLang
 * serving NVIDIA Nemotron 3.5 Decision (ADR 01020).
 *
 * Nothing here is faked but the decision model's weights. Each test starts a
 * real HTTP server on a loopback port, and the provider reaches it with the
 * real global `fetch`, so the URL, headers, body, status codes, timeouts and a
 * refused connection all go over a real socket. The server answers from a
 * script instead of from a multi-gigabyte model; the gated live suite in
 * `test/integration/live-decision.test.ts` covers a real one.
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MODELS,
  DEFAULT_DECISION_BASE_URL,
  DEFAULT_DECISION_STATE_LIMIT,
  DETECTION_ORDER,
  InferenceError,
  NEMOTRON_DECISION_MODEL,
  DecisionServerProvider,
  canDecide,
  makeProvider,
  makeProviderAsync,
  resolveProviderIdentity,
} from "../../src/index.js";
import type { DecideRequest } from "../../src/index.js";

const REQUEST: DecideRequest = {
  state: { ticket: "Since 09:12 every checkout returns a 500 error." },
  questions: {
    team: {
      type: "choice",
      instructions: "Which team should handle this ticket?",
      criteria: { billing: "Payments and refunds.", platform: "Outages and errors." },
    },
    urgent: {
      type: "choice",
      instructions: "Is this ticket urgent?",
      criteria: { yes: "It needs attention now.", no: "It can wait." },
    },
  },
};

/** What llama-server answers for REQUEST, values shortened. */
const OK = {
  model: "nemotron-3.5-decision",
  answers: {
    team: {
      type: "choice",
      choice: "platform",
      probabilities: { billing: 0.04, platform: 0.96 },
      confidence: 0.92,
    },
    urgent: {
      type: "choice",
      choice: "yes",
      probabilities: { yes: 0.88, no: 0.12 },
      confidence: 0.76,
    },
  },
  usage: { input_tokens: 412, output_tokens: 0 },
};

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

type Handler = (seen: Seen, res: ServerResponse) => void;

const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

/** A real server on a free loopback port, recording every request. */
async function serve(handler: Handler): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      const entry: Seen = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      seen.push(entry);
      handler(entry, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

function reply(body: unknown, status = 200): Handler {
  return (_seen, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
}

/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

async function failure(p: DecisionServerProvider): Promise<string> {
  const error = await p.decide(REQUEST).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(InferenceError);
  return (error as Error).message;
}

describe("construction", () => {
  it("names itself and its model, and can decide", async () => {
    const p = new DecisionServerProvider(NEMOTRON_DECISION_MODEL);
    expect(p.provider()).toBe("decision");
    expect(p.modelName()).toBe("nemotron-3.5-decision:8b-gguf-nvfp4");
    expect(canDecide(p)).toBe(true);
    expect(await p.stateLimit()).toBe(DEFAULT_DECISION_STATE_LIMIT);
  });

  it("needs no API key, since a local server takes none", () => {
    expect(() => new DecisionServerProvider("m")).not.toThrow();
  });

  it("refuses a named key variable that is not set", () => {
    vi.stubEnv("MY_DECISION_KEY", "");
    expect(() => new DecisionServerProvider("m", { apiKeyEnv: "MY_DECISION_KEY" })).toThrow(
      /needs MY_DECISION_KEY set/,
    );
  });

  it("reports the stateLimit it is given", async () => {
    const p = new DecisionServerProvider("m", { stateLimit: 120_000 });
    expect(await p.stateLimit()).toBe(120_000);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects a stateLimit of %s", (stateLimit) => {
    expect(() => new DecisionServerProvider("m", { stateLimit })).toThrow(InferenceError);
  });

  it("refuses completeJSON, which a decision model cannot answer", async () => {
    const p = new DecisionServerProvider("m");
    await expect(
      p.completeJSON({ system: "s", user: "u", schema: {}, temperature: 0 }),
    ).rejects.toThrow(/answers decisions only/);
  });
});

describe("the request", () => {
  it("posts the decision request to /v1/systemone, with the model, and no key", async () => {
    const { url, seen } = await serve(reply(OK));
    await new DecisionServerProvider("nemotron-3.5-decision", { baseUrl: url }).decide(REQUEST);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.url).toBe("/v1/systemone");
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    expect(seen[0]!.headers["authorization"]).toBeUndefined();
    expect(seen[0]!.body).toEqual({
      model: "nemotron-3.5-decision",
      state: REQUEST.state,
      questions: {
        team: { type: "choice", ...REQUEST.questions["team"] },
        urgent: { type: "choice", ...REQUEST.questions["urgent"] },
      },
    });
  });

  it("sends only the fields Nemotron's servers accept", async () => {
    // llama-server rejects any other top-level field for a text decision, and
    // any question field but type, instructions and criteria.
    const { url, seen } = await serve(reply(OK));
    await new DecisionServerProvider("m", { baseUrl: url }).decide(REQUEST);
    expect(Object.keys(seen[0]!.body).sort()).toEqual(["model", "questions", "state"]);
    for (const question of Object.values(seen[0]!.body["questions"] as object)) {
      expect(Object.keys(question as object).sort()).toEqual(["criteria", "instructions", "type"]);
    }
  });

  it("sends a bearer key when a key variable is named", async () => {
    vi.stubEnv("MY_DECISION_KEY", "secret-for-tests");
    const { url, seen } = await serve(reply(OK));
    await new DecisionServerProvider("m", { baseUrl: url, apiKeyEnv: "MY_DECISION_KEY" }).decide(
      REQUEST,
    );
    expect(seen[0]!.headers["authorization"]).toBe("Bearer secret-for-tests");
  });

  it("honours a baseUrl with a trailing slash", async () => {
    const { url, seen } = await serve(reply(OK));
    await new DecisionServerProvider("m", { baseUrl: `${url}/` }).decide(REQUEST);
    expect(seen[0]!.url).toBe("/v1/systemone");
  });

  it("applies the shared request validation before any call", async () => {
    const { url, seen } = await serve(reply(OK));
    const p = new DecisionServerProvider("m", { baseUrl: url });
    await expect(p.decide({ state: "s", questions: {} })).rejects.toThrow(/at least one question/);
    expect(seen).toHaveLength(0);
  });

  it("leaves option limits to the server, which knows its model", async () => {
    // Nemotron takes 256 options; a transformers server takes 26. A client-side
    // cap would be wrong for one of them, so the server's 400 is the answer.
    const criteria = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`o${i}`, `option ${i}`]),
    );
    const { url, seen } = await serve(
      reply({ error: { code: 400, message: "questions.q: too many options" } }, 400),
    );
    const error = await new DecisionServerProvider("m", { baseUrl: url })
      .decide({ state: "s", questions: { q: { type: "choice", instructions: "i", criteria } } })
      .catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect((error as Error).message).toContain("too many options");
  });
});

describe("the response", () => {
  it("becomes answers through the shared normalization, plus usage", async () => {
    const { url } = await serve(reply(OK));
    const res = await new DecisionServerProvider("m", { baseUrl: url }).decide(REQUEST);
    expect(res.answers["team"]).toEqual({
      choice: "platform",
      probabilities: { billing: 0.04, platform: 0.96 },
      // The server's confidence is a margin, not the choice's probability.
      // The shared rule makes it mean the same on every provider.
      confidence: 0.96,
    });
    expect(res.answers["urgent"]?.choice).toBe("yes");
    expect(res.usage).toEqual({ inputTokens: 412, outputTokens: 0 });
  });

  it("accepts an answer that leaves out its type", async () => {
    const body = structuredClone(OK) as { answers: Record<string, Record<string, unknown>> };
    for (const answer of Object.values(body.answers)) delete answer["type"];
    const { url } = await serve(reply(body));
    const res = await new DecisionServerProvider("m", { baseUrl: url }).decide(REQUEST);
    expect(res.answers["team"]?.choice).toBe("platform");
  });

  it.each([
    ["is not JSON", "<html>"],
    ["has no answers", { model: "m" }],
    ["lacks a question's answer", { answers: { team: OK.answers.team } }],
    ["answers with another type", { answers: { ...OK.answers, team: { type: "noul", noul: 0.4 } } }],
    ["has no probabilities", { answers: { ...OK.answers, team: { type: "choice", choice: "x" } } }],
  ])("is rejected as unreadable when it %s", async (_name, body) => {
    const { url } = await serve(reply(body));
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain(
      `The decision server at ${url} returned a response this library cannot read`,
    );
  });
});

describe("failures", () => {
  it("says no server is listening, and how to start one", async () => {
    const url = await closedPort();
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain(`No decision server answered at ${url}`);
    expect(message).toContain("ollama pull nemotron-3.5-decision");
  });

  it("carries the server's reason for a 400", async () => {
    const { url } = await serve(
      reply({ error: { code: 400, message: "questions.team: unsupported field: multiple" } }, 400),
    );
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain("rejected the request as invalid (HTTP 400)");
    expect(message).toContain("unsupported field: multiple");
  });

  it("says a 401 needs the server's key", async () => {
    const { url } = await serve(reply({ error: "missing bearer token" }, 401));
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain("HTTP 401");
    expect(message).toContain("apiKeyEnv");
  });

  it("says a 404 means no decision endpoint or no such model", async () => {
    const { url } = await serve(reply({ error: "model 'm' not found" }, 404));
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain("HTTP 404");
    expect(message).toContain('model "m"');
    expect(message).toContain("model 'm' not found");
  });

  it("says a 501 means the loaded model is not a decision model", async () => {
    const { url } = await serve(reply({ error: { message: "not a decision model" } }, 501));
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain("not a decision model (HTTP 501)");
  });

  it("reports any other status with its code and body text", async () => {
    const { url } = await serve(reply("upstream exploded", 502));
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url }));
    expect(message).toContain("HTTP 502");
    expect(message).toContain("upstream exploded");
  });

  it("gives up after timeoutMs", async () => {
    const { url } = await serve(() => {
      // Never answers.
    });
    const message = await failure(new DecisionServerProvider("m", { baseUrl: url, timeoutMs: 50 }));
    expect(message).toContain("timed out after 50ms");
  });
});

describe("the factory", () => {
  it("builds a server decision provider, Nemotron 3.5 Decision by default, when given a baseUrl", () => {
    // Without a baseUrl the decision provider runs in process (ADR 01023).
    const p = makeProvider({ provider: "decision", baseUrl: "http://127.0.0.1:11434" });
    expect(p).toBeInstanceOf(DecisionServerProvider);
    expect(p.modelName()).toBe(NEMOTRON_DECISION_MODEL);
    expect(
      resolveProviderIdentity({ provider: "decision", baseUrl: "http://127.0.0.1:11434" }),
    ).toEqual({ provider: "decision", model: NEMOTRON_DECISION_MODEL });
  });

  it("defaults to Ollama's address", () => {
    expect(DEFAULT_DECISION_BASE_URL).toBe("http://127.0.0.1:11434");
  });

  it("takes a model, baseUrl, key variable, timeout and stateLimit from the spec", async () => {
    vi.stubEnv("VLLM_KEY", "vllm-secret");
    const { url, seen } = await serve(reply(OK));
    const p = await makeProviderAsync({
      provider: "decision",
      model: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16",
      baseUrl: url,
      apiKeyEnv: "VLLM_KEY",
      timeoutMs: 5_000,
      decision: { stateLimit: 131_072 },
    });
    if (!canDecide(p)) throw new Error("decision must decide");
    expect(await p.stateLimit()).toBe(131_072);
    await p.decide(REQUEST);
    expect(seen[0]!.body["model"]).toBe("nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16");
    expect(seen[0]!.headers["authorization"]).toBe("Bearer vllm-secret");
  });

  it("is never picked by auto-detection", () => {
    expect(DETECTION_ORDER).not.toContain("decision");
  });
});
