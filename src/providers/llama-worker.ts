/**
 * The local-model worker: a child process that owns node-llama-cpp.
 *
 * llama.cpp reports a fatal GPU error by aborting the process (GGML_ABORT).
 * In-process, that ended the consumer — every result it had computed, gone,
 * with no exception to catch. Here it ends only this worker, and the parent
 * sees a child that exited mid-request, which it can retry on another backend.
 * ADR 01012.
 *
 * This file is forked straight from `src/` under the test suite, where Node
 * strips its types but cannot map a sibling's `.js` import to its `.ts`. So it
 * imports only Node builtins at runtime — `source-hygiene.test.ts` pins that.
 * Types are erased, so `import type` from siblings is fine.
 */
import { totalmem } from "node:os";
import type { ChatWrapper, LlamaGrammar, Token } from "node-llama-cpp";
import type {
  LlamaDecideOptions,
  LlamaDecideResult,
  LlamaDecideReuse,
  LlamaPromptOptions,
  LlamaPromptResult,
  LlamaSharedOptions,
  LlamaSharedResult,
} from "./llama-cpp.js";

/** A llama.cpp backend, as node-llama-cpp names it; `false` is the CPU. */
export type WorkerGpu = "metal" | "cuda" | "vulkan" | false;

/** What `getLlama` is asked for: one backend, or the best one not excluded. */
export type WorkerGpuRequest =
  | "auto"
  | WorkerGpu
  | { type: "auto"; exclude: WorkerGpu[] };

export interface WorkerBackendOptions {
  gpu: WorkerGpuRequest;
  /**
   * `"never"` on a fallback, so switching backends uses a prebuilt binary or
   * fails — it never starts a multi-minute CMake build mid-run.
   */
  build?: "never";
}

export interface WorkerBackendHooks {
  /**
   * Names the backend about to initialise, before it does. A crash inside
   * initialisation is then attributable, so the fallback knows what to skip.
   */
  trying(gpu: WorkerGpu): void;
}

export interface WorkerSession {
  readonly contextSize?: number;
  prompt(text: string, options: LlamaPromptOptions): Promise<LlamaPromptResult>;
  /** The session's context sequence, which `decideOn` drives. */
  readonly sequence?: DecideSequence;
  /** Present instead of `sequence` when the model is an NLI classifier (ADR 01024). */
  readonly nli?: NliSession;
  dispose(): Promise<void>;
}

/**
 * An NLI classifier's session: one premise and one hypothesis in, the
 * classifier's raw outputs out, in the model's label order. ADR 01024.
 */
export interface NliSession {
  readonly classifier: NliClassifier;
  classify(premise: string, hypothesis: string): Promise<{ logits: number[]; inputTokens: number }>;
}

/**
 * The parts of a context sequence a decision or a shared-prefix completion
 * uses: node-llama-cpp's, or the test suite's stand-in. Tokens are plain
 * numbers here.
 */
export interface DecideSequence {
  /**
   * The whole chat for one prompt, with thinking off, ending inside the opened
   * answer (after `answerPrefix`, which may be empty), as tokens.
   */
  render(user: string, answerPrefix: string): number[];
  /** Every single token that spells `label` as the next token, with or without a leading space. */
  labelTokens(label: string): number[];
  /** Hybrid and recurrent models cannot erase; they restore a checkpoint instead. */
  readonly needsCheckpoints: boolean;
  readonly nextTokenIndex: number;
  /** Input tokens evaluated so far, including any re-evaluation an erase caused. */
  inputTokens(): number;
  evaluate(tokens: number[]): Promise<void>;
  /** Snapshot the state here, when `needsCheckpoints`; otherwise nothing. */
  takeCheckpoint(): Promise<void>;
  /**
   * Evaluate `tokens` and return the next-token distribution after the last
   * one: the whole vocabulary, or with `topK` only the `topK` most likely.
   */
  probe(tokens: number[], topK?: number): Promise<Map<number, number>>;
  /** Remove tokens `[start, end)`, restoring or re-evaluating what remains as needed. */
  erase(start: number, end: number): Promise<void>;
  /** Present when the model is a decision model that reads requests in its own format. */
  readonly decision?: DecisionModel;
  /**
   * Evaluate `tokens`, then yield each token generated under the schema's
   * grammar, ending before an end-of-generation token. A yielded token is in
   * the context once the next one is asked for.
   */
  generate(
    tokens: number[],
    options: { schema: Record<string, unknown>; temperature: number },
  ): AsyncIterable<number>;
  detokenize(tokens: number[]): string;
}

/**
 * Evaluate the tokens every prompt shares once, then run `each` on each
 * prompt's own tail, erasing back to the shared start between prompts.
 * ADR 01016; completions reuse it (ADR 01018).
 *
 * Whether the erase kept the shared start is read from the token meter, not
 * assumed: a model that cannot erase and has no usable checkpoint makes
 * node-llama-cpp evaluate the start again, and that shows as input tokens.
 */
async function onSharedStart<T>(
  sequence: DecideSequence,
  rendered: number[][],
  /** `rewind` erases back to the shared start, so a prompt can run its tail again. */
  each: (tail: number[], i: number, rewind: () => Promise<void>) => Promise<T>,
): Promise<{ results: T[]; inputTokens: number; reuse?: LlamaDecideReuse }> {
  const shared = sharedPrefixLength(rendered);
  const start = sequence.inputTokens();
  if (shared > 0) await sequence.evaluate(rendered[0]!.slice(0, shared));
  if (sequence.needsCheckpoints) await sequence.takeCheckpoint();

  let reuse: LlamaDecideReuse | undefined;
  const results: T[] = [];
  for (const [i, tokens] of rendered.entries()) {
    if (i > 0) {
      const before = sequence.inputTokens();
      await sequence.erase(shared, sequence.nextTokenIndex);
      if (sequence.inputTokens() > before) reuse = "reevaluate";
      else reuse ??= sequence.needsCheckpoints ? "checkpoint" : "erase";
    }
    results.push(
      await each(tokens.slice(shared), i, () => sequence.erase(shared, sequence.nextTokenIndex)),
    );
  }
  return {
    results,
    inputTokens: sequence.inputTokens() - start,
    ...(reuse ? { reuse } : {}),
  };
}

function sequenceOf(session: WorkerSession): DecideSequence {
  if (!session.sequence) {
    throw new Error("This local-model session has no context sequence to decide on.");
  }
  return session.sequence;
}

/**
 * How many of the most likely next tokens a decision reads. The whole
 * vocabulary is six figures of entries, and building that distribution was
 * most of a question's cost. A label outside these weighs 0. ADR 01019.
 */
const DECIDE_TOP_K = 40;

/**
 * Answer a decision on one session. Every prompt is rendered whole, and the
 * tokens all prompts share are evaluated once. Each question then evaluates
 * only its own tail, reads the next-token probability of its labels among the
 * `DECIDE_TOP_K` most likely tokens, and is erased back to the shared start
 * for the next. A question none of whose labels is among them is read again
 * over the whole vocabulary, so its weights are never all 0 for want of
 * looking. ADR 01016, ADR 01019.
 */
export async function decideOn(
  session: WorkerSession,
  options: LlamaDecideOptions,
): Promise<LlamaDecideResult> {
  if (session.nli) return decideByNli(session.nli, options);
  const sequence = sequenceOf(session);
  if (sequence.decision) return decideNatively(session, sequence, sequence.decision, options);
  if (options.decisionOnly) {
    throw new Error(
      "This model is not a decision model, so the decision provider will not ask it. " +
        "Name a decision model, such as finecat-nli-v2-l or nemotron-3.5-decision-8b.",
    );
  }
  const rendered = options.prompts.map((p) => sequence.render(p, options.answerPrefix));
  const { results, inputTokens, reuse } = await onSharedStart(
    sequence,
    rendered,
    async (tail, i, rewind) => {
      const labels = (options.labels[i] ?? []).map((label) => {
        const ids = [...new Set(sequence.labelTokens(label))];
        if (ids.length === 0) {
          throw new Error(
            `The model has no single token for the answer label "${label}", so it cannot decide.`,
          );
        }
        return { label, ids };
      });
      const weigh = (next: Map<number, number>): Record<string, number> =>
        Object.fromEntries(
          labels.map(({ label, ids }) => [
            label,
            ids.reduce((sum, id) => sum + (next.get(id) ?? 0), 0),
          ]),
        );
      const weights = weigh(await sequence.probe(tail, DECIDE_TOP_K));
      if (labels.length === 0 || Object.values(weights).some((w) => w > 0)) return weights;
      await rewind();
      return weigh(await sequence.probe(tail));
    },
  );
  return {
    weights: results,
    usage: { inputTokens, outputTokens: 0 },
    ...(reuse ? { reuse } : {}),
  };
}

/**
 * An NLI classifier read out of its GGUF: a cross-encoder (FineCat,
 * ModernBERT-NLI and the like) whose classifier head scores a premise and a
 * hypothesis as entailment, neutral or contradiction. ADR 01024.
 */
export interface NliClassifier {
  /** The GGUF's architecture name, which keys the pooling override. */
  readonly architecture: string;
  /** The classifier's labels, in output order. */
  readonly labels: readonly string[];
  readonly entailment: number;
  readonly contradiction: number;
  /** Absent for a two-way classifier. */
  readonly neutral?: number;
}

const NLI_LABELS = {
  entailment: ["entailment", "entails", "entail", "entailed"],
  neutral: ["neutral"],
  contradiction: ["contradiction", "contradicts", "contradict", "contradicted"],
} as const;
type NliLabel = keyof typeof NLI_LABELS;

function nliLabelOf(name: string): NliLabel | undefined {
  const lower = name.trim().toLowerCase();
  for (const [label, aliases] of Object.entries(NLI_LABELS) as [NliLabel, readonly string[]][]) {
    if (aliases.includes(lower)) return label;
  }
  return undefined;
}

/**
 * The NLI classifier a GGUF holds, from its classifier labels, or `undefined`
 * for any other model. A classifier counts when its labels include an
 * entailment and a contradiction label and nothing that isn't an NLI label.
 */
export function nliClassifier(metadata: Record<string, unknown>): NliClassifier | undefined {
  const general = metadata["general"] as { architecture?: unknown } | undefined;
  const architecture = typeof general?.architecture === "string" ? general.architecture : undefined;
  if (!architecture) return undefined;
  const arch = metadata[architecture] as { classifier?: { output_labels?: unknown } } | undefined;
  const labels = arch?.classifier?.output_labels;
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string")) return undefined;
  const index: Partial<Record<NliLabel, number>> = {};
  for (const [i, name] of (labels as string[]).entries()) {
    const label = nliLabelOf(name);
    if (!label || index[label] !== undefined) return undefined;
    index[label] = i;
  }
  if (index.entailment === undefined || index.contradiction === undefined) return undefined;
  return {
    architecture,
    labels: labels as string[],
    entailment: index.entailment,
    contradiction: index.contradiction,
    ...(index.neutral !== undefined ? { neutral: index.neutral } : {}),
  };
}

function softmax(values: readonly number[]): number[] {
  const max = Math.max(...values);
  const exps = values.map((v) => Math.exp(v - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

/**
 * Answer a decision on an NLI classifier. The state is the premise. A question
 * whose criteria are all NLI labels (`entails`, `neutral`, `contradicts`, and
 * their spellings) is one hypothesis, its instructions, and each option weighs
 * its label's probability. Any other question is zero-shot: each criterion's
 * text is a hypothesis of its own, and each option weighs the exponential of
 * its entailment logit, so the options compete as in zero-shot classification.
 * Weights are keyed by the provider's labels, in option order. ADR 01024.
 */
export async function decideByNli(
  nli: NliSession,
  options: LlamaDecideOptions,
): Promise<LlamaDecideResult> {
  if (!options.decision) {
    throw new Error(
      "This is an NLI classifier: it answers the decision request itself, not lettered prompts.",
    );
  }
  const { state, questions } = options.decision;
  const premise = typeof state === "string" ? state : JSON.stringify(state, null, 2);
  const { classifier } = nli;
  let inputTokens = 0;
  const weights: Record<string, number>[] = [];
  for (const [i, question] of questions.entries()) {
    const letters = options.labels[i] ?? [];
    const criteria = Object.entries(question.criteria);
    const asLabels = criteria.map(([id]) => nliLabelOf(id));
    const direct =
      asLabels.every((label) => label !== undefined && classifier[label] !== undefined) &&
      new Set(asLabels).size === asLabels.length;
    if (direct) {
      const { logits, inputTokens: used } = await nli.classify(premise, question.instructions);
      inputTokens += used;
      const probabilities = softmax(logits);
      weights.push(
        Object.fromEntries(
          letters.map((letter, j) => [letter, probabilities[classifier[asLabels[j]!]!] ?? 0]),
        ),
      );
      continue;
    }
    const entailment: number[] = [];
    for (const [, text] of criteria) {
      const { logits, inputTokens: used } = await nli.classify(premise, text);
      inputTokens += used;
      entailment.push(logits[classifier.entailment] ?? Number.NEGATIVE_INFINITY);
    }
    const competing = softmax(entailment);
    weights.push(Object.fromEntries(letters.map((letter, j) => [letter, competing[j] ?? 0])));
  }
  return { weights, usage: { inputTokens, outputTokens: 0 } };
}

/**
 * A decision model that reads a request in its own format and answers at a
 * mask token, as llama-server's decision code reads it. ADR 01020.
 */
export interface DecisionModel {
  /** One question's whole prompt, as tokens, ending at the mask the answer is read at. */
  render(state: unknown, question: { instructions: string; criteria: Record<string, string> }): number[];
  /** The token option `i` is read at, in option order. */
  readonly labelTokens: number[];
  /** The model's own temperature for a choice among `options` options. */
  temperature(options: number): number;
}

type Tokenize = (text: string, specialTokens: boolean) => number[];

/** The one `systemone` template shape Nemotron ships: a header and a footer around the content. */
const SYSTEMONE_TEMPLATE =
  /^\{%-\s*if decision_part != 'question'\s*-%\}\s*\{\{-\s*'((?:[^'\\]|\\.)*)'\s*-\}\}\s*\{%-\s*endif\s*-%\}\s*\{\{-\s*decision_content\s*-\}\}\s*\{%-\s*if decision_part != 'state'\s*-%\}\s*\{\{-\s*'((?:[^'\\]|\\.)*)'\s*-\}\}\s*\{%-\s*endif\s*-%\}\s*$/;

const unescapeJinja = (s: string): string =>
  s.replace(/\\(.)/g, (_, c: string) => ({ n: "\n", t: "\t", r: "\r" })[c] ?? c);

/**
 * Python's `json.dumps` with `", "` and `": "` separators and non-ASCII kept,
 * which is how llama-server writes the request into Nemotron's prompt.
 * ponytail: numbers are JavaScript's spelling, so a float Python would write
 * as `1.0` or `1e+16` differs; send such numbers as strings if that matters.
 */
function pyJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyJson).join(", ")}]`;
  if (value && typeof value === "object") {
    const items = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyJson(v)}`);
    return `{${items.join(", ")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const unreadable = (why: string): Error =>
  new Error(`This Nemotron decision model cannot be read: ${why}.`);

/**
 * Nemotron 3.5 Decision's prompt and labels, read out of its GGUF metadata,
 * or `undefined` for any other model. The layout is llama-server's
 * `fill_task_nemotron` (llama.cpp 441c230): the template's header, then
 * `{"state": …` as plain text, the state-end token, then
 * `, "question": …, "options": […]}` as plain text, then the template's
 * footer, which ends at the mask token.
 */
export function nemotronDecisionModel(
  metadata: Record<string, unknown>,
  tokenize: Tokenize,
): DecisionModel | undefined {
  const meta = metadata as {
    general?: { architecture?: string };
    tokenizer?: Record<string, unknown> & { ggml?: { mask_token_id?: number } };
  } & Record<string, { decision?: Record<string, unknown> } | undefined>;
  const arch = meta.general?.architecture;
  const decision = arch ? meta[arch]?.decision : undefined;
  if (decision?.["type"] !== "nvidia-nemotron-decision") return undefined;

  const tokenizer = meta.tokenizer ?? {};
  const template =
    tokenizer["chat_template.systemone"] ??
    (tokenizer["chat_template"] as Record<string, unknown> | undefined)?.["systemone"];
  const match = typeof template === "string" ? SYSTEMONE_TEMPLATE.exec(template) : null;
  if (!match) {
    throw unreadable("its systemone template is not the shape this library reads");
  }
  const header = unescapeJinja(match[1]!);
  const footer = unescapeJinja(match[2]!);
  const mask = tokenizer.ggml?.mask_token_id;
  if (mask == null) throw unreadable("it has no mask token");
  const stateEnd = decision["state_end_token_id"] as number | undefined;

  const labels = (decision["labels"] as string[] | undefined) ?? [];
  const labelTokens = labels.map((label) => {
    const tokens = tokenize(label, false);
    if (tokens.length !== 1) {
      throw unreadable(`its label "${label}" is not a single token`);
    }
    return tokens[0]!;
  });

  // Transformers removes its private marking characters from user input, and so does llama-server.
  const plain = (text: string): number[] =>
    tokenize(text.replace(/[\u{F0000}\u{F0001}]/gu, ""), false);

  return {
    labelTokens,
    render(state, question) {
      const criteria = Object.entries(question.criteria);
      if (criteria.length > labels.length) {
        throw new Error(
          `This Nemotron decision model reads at most ${labels.length} options; ` +
            `a question has ${criteria.length}.`,
        );
      }
      const options = criteria.map(([label, meaning], i) => ({ code: labels[i], label, meaning }));
      const prefix = `{"state": ${pyJson(state)}`;
      const suffix = `, "question": ${pyJson(question.instructions)}, "options": ${pyJson(options)}}`;
      // The request is plain text, so a special-token spelling in it stays text.
      // ponytail: llama-server tokenizes such a spelling apart from its neighbours,
      // which can split the surrounding text differently; only text naming one differs.
      const tokens = [
        ...tokenize(header, true),
        ...(stateEnd == null ? plain(prefix + suffix) : [...plain(prefix), stateEnd, ...plain(suffix)]),
        ...tokenize(footer, true),
      ];
      if (tokens.at(-1) !== mask || tokens.filter((t) => t === mask).length !== 1) {
        throw unreadable("its prompt does not end at a single mask token");
      }
      return tokens;
    },
    temperature(n) {
      const bucket = n <= 2 ? "2" : n <= 5 ? "3_5" : n <= 10 ? "6_10" : "11";
      const choice = (decision["temperature"] as Record<string, unknown> | undefined)?.["choice"];
      const t = typeof choice === "number" ? choice : (choice as Record<string, number> | undefined)?.[bucket];
      return typeof t === "number" && t > 0 ? t : 1;
    },
  };
}

/**
 * Answer a decision on a decision model. Its attention is bidirectional, so
 * every token sees every other and nothing evaluated for one question is valid
 * for the next: each question is evaluated whole, from an empty sequence, and
 * its options are read at the mask with the model's temperature. Weights are
 * keyed by the provider's labels, in option order, as for any other model.
 */
async function decideNatively(
  session: WorkerSession,
  sequence: DecideSequence,
  model: DecisionModel,
  options: LlamaDecideOptions,
): Promise<LlamaDecideResult> {
  if (!options.decision) {
    throw new Error(
      "This is a decision model: it answers the decision request itself, not lettered prompts.",
    );
  }
  const start = sequence.inputTokens();
  const weights: Record<string, number>[] = [];
  for (const [i, question] of options.decision.questions.entries()) {
    const tokens = model.render(options.decision.state, question);
    if (session.contextSize != null && tokens.length > session.contextSize) {
      throw new Error(
        `This decision question needs ${tokens.length} tokens, more than the context of ` +
          `${session.contextSize} tokens.`,
      );
    }
    if (sequence.nextTokenIndex > 0) await sequence.erase(0, sequence.nextTokenIndex);
    const next = await sequence.probe(tokens);
    const labels = options.labels[i] ?? [];
    const t = model.temperature(labels.length);
    weights.push(
      Object.fromEntries(
        labels.map((label, j) => [label, (next.get(model.labelTokens[j]!) ?? 0) ** (1 / t)]),
      ),
    );
  }
  return { weights, usage: { inputTokens: sequence.inputTokens() - start, outputTokens: 0 } };
}

/**
 * Generate one JSON answer per prompt on one session, the shared start
 * evaluated once as for a decision. Each answer is generated under the
 * schema's grammar until the value is complete, the model ends it, or
 * `maxTokens` cuts it off. A failure is that prompt's alone: it is recorded,
 * and the next prompt starts from the shared start as usual. ADR 01018.
 */
export async function completeSharedOn(
  session: WorkerSession,
  options: LlamaSharedOptions,
): Promise<LlamaSharedResult> {
  const sequence = sequenceOf(session);
  const rendered = options.prompts.map((p) => sequence.render(p, ""));
  let outputTokens = 0;
  const { results, inputTokens, reuse } = await onSharedStart(
    sequence,
    rendered,
    async (tail) => {
      const generated: number[] = [];
      try {
        let text = "";
        let stopReason = "eogToken";
        for await (const token of sequence.generate(tail, options)) {
          generated.push(token);
          text = sequence.detokenize(generated);
          // The grammar still allows trailing whitespace; the value is done.
          if (isCompleteJson(text)) {
            stopReason = "complete";
            break;
          }
          if (options.maxTokens != null && generated.length >= options.maxTokens) {
            stopReason = "maxTokens";
            break;
          }
        }
        return { text, stopReason };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      } finally {
        outputTokens += generated.length;
      }
    },
  );
  return {
    outputs: results,
    usage: { inputTokens, outputTokens },
    ...(reuse ? { reuse } : {}),
  };
}

/**
 * Whether `text` is a whole JSON object or array, counting the opening brace
 * a grammar can leave off (ADR 01010), which the provider restores. Only text
 * that ends in a closer is tried: no proper prefix of an object parses.
 */
function isCompleteJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith("}") && !trimmed.endsWith("]")) return false;
  for (const candidate of [trimmed, `{${trimmed}`]) {
    try {
      JSON.parse(candidate);
      return true;
    } catch {
      // Not this spelling.
    }
  }
  return false;
}

/**
 * node-llama-cpp's JSON-schema grammar with every optional space and newline
 * between tokens taken out, so the model writes compact JSON. Its grammar
 * allows pretty-printing, and a model that takes it up spends tokens on
 * indentation: 97% of a reasoning-first shared-prefix request was decoding.
 * node-llama-cpp 3.19 has no option for this, so the grammar text it builds is
 * rewritten here. ADR 01019.
 *
 * The rewrite relies on how node-llama-cpp spells whitespace: rules named
 * `whitespace-…-rule` and `comma-whitespace-…-rule`, and an inline `[ ]?`
 * after a colon. The first become empty and a bare comma; the last is dropped
 * wherever it stands outside a quoted literal or a character class. Everything
 * else, `maxLength` and the root's trailing stop sequence among it, is left as
 * it was.
 */
export function compactJsonGrammar(gbnf: string): string {
  return gbnf
    .split("\n")
    .map((line) => {
      const at = line.indexOf(" ::= ");
      if (at < 0) return line;
      const name = line.slice(0, at);
      if (/^comma-whitespace-.*-rule$/.test(name)) return `${name} ::= ","`;
      if (/^whitespace-.*-rule$/.test(name)) return `${name} ::= ""`;
      return `${name} ::= ${withoutOptionalSpaces(line.slice(at + " ::= ".length))}`;
    })
    .join("\n");
}

/** A rule body without its `[ ]?` terms, skipping quoted literals and character classes whole. */
function withoutOptionalSpaces(body: string): string {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c !== '"' && c !== "[") {
      out += c;
      i++;
      continue;
    }
    const close = c === '"' ? '"' : "]";
    let j = i + 1;
    while (j < body.length && body[j] !== close) j += body[j] === "\\" ? 2 : 1;
    const term = body.slice(i, j + 1);
    if (term === "[ ]" && body[j + 1] === "?") {
      // The term, its `?`, and the space that separated it from the next.
      i = j + 2 + (body[j + 2] === " " ? 1 : 0);
      continue;
    }
    out += term;
    i = j + 1;
  }
  return out.trimEnd();
}

/** Tokens every prompt starts with, leaving each at least one of its own. */
function sharedPrefixLength(rendered: number[][]): number {
  const [first, ...rest] = rendered;
  if (!first) return 0;
  let length = Math.min(...rendered.map((tokens) => tokens.length)) - 1;
  for (const tokens of rest) {
    let i = 0;
    while (i < length && tokens[i] === first[i]) i++;
    length = i;
  }
  return Math.max(0, length);
}

/** A context and its one sequence, which outlive the sessions opened on it. */
export interface WorkerContext {
  /** Tokens the backend actually created, which may round the request up. */
  readonly contextSize?: number;
  /** Empty the sequence: no tokens, no checkpoints. */
  clear(): Promise<void>;
  /** A session over the sequence. Disposing it leaves the context as it is. */
  session(systemPrompt: string): WorkerSession;
  dispose(): Promise<void>;
}

export interface WorkerModel {
  readonly trainContextSize?: number;
  /** True for an NLI classifier, which is sized by pair, not by chat prompt (ADR 01024). */
  readonly nliClassifier?: boolean;
  /** One count per text. */
  countTokens(texts: string[]): number[];
  createContext(contextSize: number): Promise<WorkerContext>;
  dispose(): Promise<void>;
}

/** A model whose sessions reuse one idle context — see `reusingContexts`. */
export interface PooledModel {
  readonly trainContextSize?: number;
  readonly nliClassifier?: boolean;
  countTokens(texts: string[]): number[];
  createSession(systemPrompt: string, contextSize?: number): Promise<WorkerSession>;
  dispose(): Promise<void>;
}

/**
 * Keep one idle context per model, and open the next session on it rather
 * than on a new one: creating a context took about 200 ms of every call.
 * ADR 01019.
 *
 * A session takes the idle context when it holds at least the size asked for
 * and at most twice it, after emptying it. Otherwise a context of the size
 * asked for is created, and the idle one is disposed. So memory stays within
 * twice what a call needs (ADR 01011), and a call never gets less. When a
 * session ends its context becomes the idle one, unless another already is;
 * then it is disposed. A worker that crashes takes its contexts with it, and
 * the replacement creates its own.
 */
export function reusingContexts(model: WorkerModel): PooledModel {
  let idle: WorkerContext | undefined;
  let disposed = false;
  return {
    trainContextSize: model.trainContextSize,
    ...(model.nliClassifier ? { nliClassifier: true } : {}),
    countTokens: (texts) => model.countTokens(texts),
    async createSession(systemPrompt, contextSize = DEFAULT_CONTEXT_SIZE) {
      let context = idle;
      idle = undefined;
      const size = context?.contextSize ?? contextSize;
      if (context && size >= contextSize && size <= 2 * contextSize) {
        await context.clear();
      } else {
        await context?.dispose();
        context = await model.createContext(contextSize);
      }
      const held = context;
      const session = held.session(systemPrompt);
      let ended = false;
      return {
        contextSize: session.contextSize,
        sequence: session.sequence,
        ...(session.nli ? { nli: session.nli } : {}),
        prompt: (text, options) => session.prompt(text, options),
        async dispose() {
          if (ended) return;
          ended = true;
          await session.dispose();
          if (!idle && !disposed) idle = held;
          else await held.dispose();
        },
      };
    },
    async dispose() {
      disposed = true;
      const context = idle;
      idle = undefined;
      await context?.dispose();
      await model.dispose();
    },
  };
}

export interface WorkerBackend {
  /** The backend that actually initialised. */
  readonly gpu: WorkerGpu;
  /** Memory available for weights, in bytes — see `getMemoryBudgetBytes`. */
  memoryBudget(): Promise<number>;
  loadModel(path: string): Promise<WorkerModel>;
}

/**
 * The context an unsized session gets — the same default `llama-cpp.ts` uses.
 * Restated rather than imported: this file may import only Node builtins.
 */
const DEFAULT_CONTEXT_SIZE = 8192;

type CreateWorkerBackend = (
  options: WorkerBackendOptions,
  hooks: WorkerBackendHooks,
) => Promise<WorkerBackend>;

/**
 * Open a backend from an imported module: node-llama-cpp itself, or — in the
 * test suite — a module exporting `createWorkerBackend`, which stands in for
 * the inference while the process, the IPC, and the crash stay real.
 */
export function openBackend(
  mod: unknown,
  options: WorkerBackendOptions,
  hooks: WorkerBackendHooks,
): Promise<WorkerBackend> {
  const custom = (mod as { createWorkerBackend?: CreateWorkerBackend })
    .createWorkerBackend;
  if (typeof custom === "function") return custom(options, hooks);
  return nodeLlamaCppBackend(mod as typeof import("node-llama-cpp"), options, hooks);
}

async function nodeLlamaCppBackend(
  mod: typeof import("node-llama-cpp"),
  options: WorkerBackendOptions,
  hooks: WorkerBackendHooks,
): Promise<WorkerBackend> {
  const {
    getLlama,
    getLlamaGpuTypes,
    LlamaChatSession,
    LlamaGrammarEvaluationState,
    TokenMeter,
    readGgufFileInfo,
  } = mod;
  const { Gemma4ChatWrapper, QwenChatWrapper } = mod;

  /**
   * The chat template with thinking off. A decision reads the token right
   * after the answer prefix, so a model that opened a thought block there
   * would put its mass on the block, not on a letter. Qwen3 and 3.5 get the
   * empty `<think></think>` their template uses when thinking is disabled;
   * Gemma 4 gets its non-reasoning prompt. Other templates are used as is.
   */
  const withoutThinking = (wrapper: ChatWrapper): ChatWrapper => {
    if (wrapper instanceof QwenChatWrapper) {
      return new QwenChatWrapper({
        variation: wrapper.variation,
        keepOnlyLastThought: wrapper.keepOnlyLastThought,
        thoughts: "discourage",
      });
    }
    if (wrapper instanceof Gemma4ChatWrapper && wrapper.reasoning) {
      return new Gemma4ChatWrapper({
        reasoning: false,
        keepOnlyLastThought: wrapper.keepOnlyLastThought,
      });
    }
    return wrapper;
  };

  if (options.gpu === "auto" || typeof options.gpu === "object") {
    // getLlama picks the best supported backend not excluded; name that one
    // first. If getLlama settles on another, `llama.gpu` below is the truth.
    const exclude = typeof options.gpu === "object" ? options.gpu.exclude : [];
    const supported = await getLlamaGpuTypes("supported").catch(
      (): WorkerGpu[] => [],
    );
    hooks.trying(supported.find((g) => g !== false && !exclude.includes(g)) ?? false);
  } else {
    hooks.trying(options.gpu);
  }

  const llama = await getLlama({
    gpu: options.gpu,
    ...(options.build ? { build: options.build } : {}),
  });

  /** The schema's grammar, compact: see `compactJsonGrammar`. */
  const jsonGrammar = async (schema: Record<string, unknown>): Promise<LlamaGrammar> => {
    const full = await llama.createGrammarForJsonSchema(
      schema as Parameters<typeof llama.createGrammarForJsonSchema>[0],
    );
    return llama.createGrammar({
      grammar: compactJsonGrammar(full.grammar),
      stopGenerationTriggers: full.stopGenerationTriggers,
      trimWhitespaceSuffix: full.trimWhitespaceSuffix,
    });
  };

  return {
    gpu: llama.gpu,

    async memoryBudget() {
      // Half of RAM is what a judge can reasonably claim on a shared machine;
      // a GPU's free VRAM is usable outright.
      const ramBudget = totalmem() / 2;
      try {
        const vram = await llama.getVramState();
        // The LARGER of the two, not VRAM in preference to RAM: llama.cpp
        // offloads the layers that fit onto the GPU and keeps the rest in
        // system RAM, so a small GPU beside plenty of RAM still runs a big
        // model. Sizing off VRAM alone would idle most of such a machine.
        return Math.max(vram.free, ramBudget);
      } catch {
        // CPU-only builds and probe failures are normal, never fatal.
        return ramBudget;
      }
    },

    async loadModel(path) {
      // An NLI classifier is read through an embedding context with rank
      // pooling, which returns every classifier output; llama.cpp's converter
      // writes no pooling type for one, so it is set here. ADR 01024.
      const header = await readGgufFileInfo(path, { readTensorInfo: false, sourceType: "filesystem" });
      const nli = nliClassifier(header.metadata as unknown as Record<string, unknown>);
      if (nli) return loadNliClassifier(llama, path, nli);
      const model = await llama.loadModel({ modelPath: path });
      const decision = nemotronDecisionModel(
        model.fileInfo.metadata as unknown as Record<string, unknown>,
        (text, special) => model.tokenize(text, special),
      );
      // Resolving the chat template took about 120 ms a session on Qwen3.5,
      // and it is the model's, so it is resolved once.
      let chatWrapper: ChatWrapper | undefined;
      return {
        trainContextSize: model.trainContextSize,
        countTokens: (texts) => texts.map((text) => model.tokenize(text).length),
        async createContext(contextSize) {
          // Always an explicit size. Left out, node-llama-cpp sizes the context
          // to free memory, which is the bug ADR 01011 records. A decision
          // model's bidirectional attention needs a question in one batch.
          const context = await model.createContext({
            contextSize,
            ...(decision ? { batchSize: contextSize } : {}),
          });
          const sequence = context.getSequence();
          return {
            contextSize: context.contextSize,
            // Every token, and with them every checkpoint.
            clear: () => sequence.clearHistory(),
            dispose: () => context.dispose(),
            session(systemPrompt) {
              const session = new LlamaChatSession({
                contextSequence: sequence,
                systemPrompt,
                ...(chatWrapper ? { chatWrapper } : {}),
              });
              chatWrapper ??= session.chatWrapper;
              const chat = withoutThinking(session.chatWrapper);
              const grammars = new WeakMap<object, LlamaGrammar>();
              return {
                contextSize: context.contextSize,
                sequence: {
                  ...(decision ? { decision } : {}),
                  get needsCheckpoints() {
                    return sequence.needsCheckpoints;
                  },
                  get nextTokenIndex() {
                    return sequence.nextTokenIndex;
                  },
                  inputTokens: () => sequence.tokenMeter.usedInputTokens,
                  render(user, answerPrefix) {
                    const { contextText } = chat.generateContextState({
                      chatHistory: [
                        { type: "system", text: systemPrompt },
                        { type: "user", text: user },
                        { type: "model", response: answerPrefix ? [answerPrefix] : [] },
                      ],
                    });
                    return contextText.tokenize(model.tokenizer);
                  },
                  detokenize: (tokens) => model.detokenize(tokens as Token[]),
                  async *generate(tokens, generateOptions) {
                    if (decision) {
                      throw new Error("This is a decision model; it cannot write text. Call decide() on it.");
                    }
                    // One grammar per schema object: every item of a request
                    // shares it, and each gets an evaluation state of its own.
                    let grammar = grammars.get(generateOptions.schema);
                    if (!grammar) {
                      grammar = await jsonGrammar(generateOptions.schema);
                      grammars.set(generateOptions.schema, grammar);
                    }
                    yield* sequence.evaluate(tokens as Token[], {
                      temperature: generateOptions.temperature,
                      grammarEvaluationState: new LlamaGrammarEvaluationState({ model, grammar }),
                    });
                  },
                  labelTokens: (label) =>
                    [
                      model.tokenize(label, false, "trimLeadingSpace"),
                      model.tokenize(` ${label}`, false),
                    ].flatMap((tokens) => (tokens.length === 1 ? tokens : [])),
                  evaluate: (tokens) =>
                    sequence.evaluateWithoutGeneratingNewTokens(tokens as Token[]),
                  takeCheckpoint: () => sequence.takeCheckpoint(),
                  erase: (start, end) => sequence.eraseContextTokenRanges([{ start, end }]),
                  async probe(tokens, topK) {
                    const last = tokens.length - 1;
                    // Temperature 0 samples greedily, so its distribution is the
                    // softmax over the whole vocabulary. With topK, temperature 1
                    // keeps the softmax as it is, truncated to the topK most likely
                    // tokens; topP 1 stops node-llama-cpp's default 0.95 from
                    // cutting that short. Ratios between tokens are unchanged.
                    const generateNext = {
                      probabilities: true,
                      ...(topK != null ? { options: { topK, topP: 1, minP: 0, temperature: 1 } } : {}),
                    };
                    const output = await sequence.controlledEvaluate(
                      (tokens as Token[]).map((token, i) =>
                        i === last ? [token, { generateNext }] : token,
                      ),
                    );
                    return output[last]?.next.probabilities ?? new Map<number, number>();
                  },
                },
                async prompt(text, promptOptions) {
                  if (decision) {
                    throw new Error(
                      "This is a decision model; it cannot write text. Call decide() on it.",
                    );
                  }
                  const grammar = await jsonGrammar(promptOptions.schema);
                  const before = sequence.tokenMeter.getState();
                  const result = await session.promptWithMeta(text, {
                    grammar,
                    temperature: promptOptions.temperature,
                    budgets: { thoughtTokens: promptOptions.thoughtTokens },
                    ...(promptOptions.maxTokens != null
                      ? { maxTokens: promptOptions.maxTokens }
                      : {}),
                  });
                  // promptWithMeta does not report usage; the sequence's meter does.
                  const diff = TokenMeter.diff(sequence.tokenMeter, before);
                  return {
                    text: result.responseText,
                    stopReason: result.stopReason,
                    usage: {
                      inputTokens: diff.usedInputTokens,
                      outputTokens: diff.usedOutputTokens,
                    },
                  };
                },
                async dispose() {
                  // The context and its sequence stay, for the next session.
                  session.dispose({ disposeSequence: false });
                },
              };
            },
          };
        },
        async dispose() {
          await model.dispose();
        },
      };
    },
  };
}

/** Pooling type 4 in llama.cpp: the classifier head's outputs, one per label. */
const RANK_POOLING = 4;

/**
 * Load an NLI classifier: the GGUF with its pooling set to rank, and each
 * session an embedding context whose vector is the classifier's outputs.
 * Every call here is node-llama-cpp's public API. ADR 01024.
 */
async function loadNliClassifier(
  llama: Awaited<ReturnType<typeof import("node-llama-cpp")["getLlama"]>>,
  path: string,
  classifier: NliClassifier,
): Promise<WorkerModel> {
  const model = await llama.loadModel({
    modelPath: path,
    metadataOverrides: {
      [classifier.architecture]: { pooling_type: RANK_POOLING },
    } as Parameters<typeof llama.loadModel>[0]["metadataOverrides"],
  });
  const separator = model.tokens.sep ?? model.tokens.eos;
  if (separator == null) {
    await model.dispose();
    throw new Error("This NLI classifier has no separator token, so a pair cannot be built.");
  }
  const refuse = (): never => {
    throw new Error("This is an NLI classifier; it cannot write text. Call decide() on it.");
  };
  return {
    trainContextSize: model.trainContextSize,
    nliClassifier: true,
    countTokens: (texts) => texts.map((text) => model.tokenize(text).length),
    async createContext(contextSize) {
      const size = Math.min(contextSize, model.trainContextSize ?? contextSize);
      const embedding = await model.createEmbeddingContext({ contextSize: size });
      const nli: NliSession = {
        classifier,
        async classify(premise, hypothesis) {
          // [CLS] premise [SEP] hypothesis [SEP]: getEmbeddingFor adds the
          // model's first and last tokens itself.
          const tokens = [...model.tokenize(premise), separator, ...model.tokenize(hypothesis)];
          if (tokens.length + 2 > size) {
            throw new Error(
              `This NLI question needs ${tokens.length + 2} tokens, more than the context of ${size} tokens.`,
            );
          }
          const { vector } = await embedding.getEmbeddingFor(tokens);
          if (vector.length !== classifier.labels.length) {
            throw new Error(
              `This NLI classifier returned ${vector.length} outputs for ${classifier.labels.length} ` +
                `labels; the installed node-llama-cpp may read classifiers differently.`,
            );
          }
          return { logits: [...vector], inputTokens: tokens.length + 2 };
        },
      };
      return {
        contextSize: size,
        clear: async () => undefined,
        dispose: () => embedding.dispose(),
        session() {
          return {
            contextSize: size,
            nli,
            prompt: async () => refuse(),
            async dispose() {},
          };
        },
      };
    },
    async dispose() {
      await model.dispose();
    },
  };
}

/** One request from the parent. Every one gets exactly one reply. */
export type WorkerRequest = { id: number } & (
  | { op: "init"; moduleUrl: string; options: WorkerBackendOptions }
  | { op: "memoryBudget" }
  | { op: "loadModel"; path: string }
  | { op: "countTokens"; modelId: number; texts: string[] }
  | { op: "createSession"; modelId: number; systemPrompt: string; contextSize?: number }
  | { op: "prompt"; sessionId: number; text: string; options: LlamaPromptOptions }
  | { op: "decide"; sessionId: number; options: LlamaDecideOptions }
  | { op: "completeShared"; sessionId: number; options: LlamaSharedOptions }
  | { op: "disposeSession"; sessionId: number }
  | { op: "disposeModel"; modelId: number }
  | { op: "shutdown" }
);

export type WorkerMessage =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { name: string; message: string } }
  | { event: "trying"; gpu: WorkerGpu };

/** Set by the parent at fork time, so importing this file never serves. */
export const WORKER_ENV_FLAG = "INFERENCE_LLAMA_WORKER";

function serve(): void {
  // Anything this worker spawns is not a worker.
  delete process.env[WORKER_ENV_FLAG];
  let backend: Promise<WorkerBackend> | undefined;
  const models = new Map<number, PooledModel>();
  const sessions = new Map<number, WorkerSession>();
  let nextId = 1;

  const send = (message: WorkerMessage, then?: () => void): void => {
    try {
      process.send!(message, undefined, {}, () => then?.());
    } catch {
      // The parent is gone; `disconnect` below ends this process.
    }
  };

  const ready = (): Promise<WorkerBackend> => {
    if (!backend) throw new Error("The local-model worker was not initialised.");
    return backend;
  };
  const model = (id: number): PooledModel => {
    const found = models.get(id);
    if (!found) throw new Error(`The local-model worker has no model ${id}.`);
    return found;
  };
  const session = (id: number): WorkerSession => {
    const found = sessions.get(id);
    if (!found) throw new Error(`The local-model worker has no session ${id}.`);
    return found;
  };

  async function dispatch(request: WorkerRequest): Promise<unknown> {
    switch (request.op) {
      case "init": {
        const mod: unknown = await import(request.moduleUrl);
        backend = openBackend(mod, request.options, {
          trying: (gpu) => send({ event: "trying", gpu }),
        });
        return { gpu: (await backend).gpu };
      }
      case "memoryBudget":
        return (await ready()).memoryBudget();
      case "loadModel": {
        const loaded = reusingContexts(await (await ready()).loadModel(request.path));
        const modelId = nextId++;
        models.set(modelId, loaded);
        return {
          modelId,
          trainContextSize: loaded.trainContextSize,
          ...(loaded.nliClassifier ? { nliClassifier: true } : {}),
        };
      }
      case "countTokens":
        return model(request.modelId).countTokens(request.texts);
      case "createSession": {
        const opened = await model(request.modelId).createSession(
          request.systemPrompt,
          request.contextSize,
        );
        const sessionId = nextId++;
        sessions.set(sessionId, opened);
        return { sessionId, contextSize: opened.contextSize };
      }
      case "prompt":
        return session(request.sessionId).prompt(request.text, request.options);
      case "decide":
        return decideOn(session(request.sessionId), request.options);
      case "completeShared":
        return completeSharedOn(session(request.sessionId), request.options);
      case "disposeSession": {
        const found = sessions.get(request.sessionId);
        sessions.delete(request.sessionId);
        await found?.dispose();
        return null;
      }
      case "disposeModel": {
        const found = models.get(request.modelId);
        models.delete(request.modelId);
        await found?.dispose();
        return null;
      }
      case "shutdown": {
        await Promise.allSettled([...sessions.values()].map((s) => s.dispose()));
        await Promise.allSettled([...models.values()].map((m) => m.dispose()));
        sessions.clear();
        models.clear();
        return null;
      }
    }
  }

  process.on("message", (request: WorkerRequest) => {
    void dispatch(request).then(
      (value) =>
        send({ id: request.id, ok: true, value: value ?? null }, () => {
          if (request.op === "shutdown") process.exit(0);
        }),
      (e: unknown) =>
        send({
          id: request.id,
          ok: false,
          error: {
            name: e instanceof Error ? e.name : "Error",
            message: e instanceof Error ? e.message : String(e),
          },
        }),
    );
  });

  // The parent exited, crashed, or was killed: nothing is left to answer.
  process.on("disconnect", () => process.exit(0));
}

if (process.send && process.env[WORKER_ENV_FLAG] === "1") serve();
