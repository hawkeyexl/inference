/**
 * Public API for @hawkeyexl/inference.
 *
 * One entry point covers both layers: schema-constrained completion (the
 * provider contract, the four providers, cache, cost, retry) and the
 * LLM-as-judge ensemble built on top of it. Consumers that only need
 * structured extraction ignore the judge exports (ADR 01001).
 */

// Errors
export { InferenceError } from "./types.js";

// Runtime
export { resetNodeVersionWarning } from "./runtime.js";

// Provider contract
export type {
  CompleteJSONRequest,
  CompleteJSONResponse,
  ExecFn,
  ExecOptions,
  ExecResult,
  InferenceProvider,
  SharedJSONAnswer,
  SharedJSONRequest,
  SharedJSONResponse,
  TokenUsage,
} from "./providers/types.js";

// Decision capability — optional, detected with canDecide (ADR 01013)
export { canDecide } from "./providers/decide.js";
export type {
  DecideAnswer,
  DecideQuestion,
  DecideRequest,
  DecideResponse,
  DecisionProvider,
} from "./providers/decide.js";

// Provider factory
export {
  makeProvider,
  makeProviderAsync,
  resolveProviderIdentity,
  resolveProviderIdentityAsync,
  DEFAULT_MODELS,
  DEFAULT_OPENAI_BASE_URL,
} from "./providers/index.js";
export type {
  ProviderIdentity,
  ProviderName,
  ProviderSelector,
  ProviderSpec,
} from "./providers/index.js";
export {
  DETECTION_ORDER,
  availableProviders,
  detectProvider,
  resetClaudeCliProbe,
  resetProviderDetectionWarning,
} from "./providers/detect.js";

// Concrete providers, for consumers that construct them directly
export { AnthropicProvider } from "./providers/anthropic.js";
export type { AnthropicProviderOptions } from "./providers/anthropic.js";
export {
  OpenAICompatProvider,
  extractJson,
  stripNulls,
  toStrictSchema,
} from "./providers/openai-compat.js";
export type { OpenAICompatProviderOptions } from "./providers/openai-compat.js";
export { ClaudeCliProvider } from "./providers/claude-cli.js";
export { DEFAULT_JEV_BASE_URL, JevProvider } from "./providers/jev.js";
export type { JevProviderOptions } from "./providers/jev.js";
export {
  DEFAULT_DECISION_BASE_URL,
  DEFAULT_DECISION_STATE_LIMIT,
  NEMOTRON_DECISION_MODEL,
  DecisionServerProvider,
} from "./providers/decision-server.js";
export type { DecisionServerProviderOptions } from "./providers/decision-server.js";
export { MockProvider, mockVerdict } from "./providers/mock.js";
export type {
  MockDecision,
  MockDecisions,
  MockProviderOptions,
  MockResponse,
} from "./providers/mock.js";

// Local models (llama.cpp). `node-llama-cpp` is an optional peer dependency —
// importing these names does not load it; constructing a provider does.
export {
  DEFAULT_DECISION_MODEL,
  FAST_DECISION_MODEL,
  NEMOTRON_LOCAL_DECISION_MODEL,
  resolveDecisionModel,
  LLAMA_MODELS,
  LLAMA_SELECTORS,
  LLAMA_TIERS,
  aliasForTier,
  blobNameFor,
  defaultLlamaModelsDirectory,
  isLlamaSelector,
  isModelDownloaded,
  resolveLlamaModelRef,
  tierForBudget,
  uriForTier,
} from "./providers/llama-models.js";
export type {
  LlamaModelEntry,
  LlamaSelector,
  LlamaTier,
} from "./providers/llama-models.js";
export {
  LlamaCppProvider,
  defaultLlamaRuntime,
  disposeLlamaModels,
} from "./providers/llama-cpp.js";
export type {
  LlamaCppProviderOptions,
  LlamaDecideOptions,
  LlamaDecideResult,
  LlamaDecideReuse,
  LlamaGpu,
  LlamaLoadedModel,
  LlamaPromptOptions,
  LlamaPromptResult,
  LlamaRuntime,
  LlamaSession,
  LlamaSharedOptions,
  LlamaSharedResult,
  ModelHostMode,
} from "./providers/llama-cpp.js";
export {
  ModelHostBusyError,
  leaseModelHost,
  modelHostStatus,
  releaseModelHost,
} from "./providers/model-host.js";
export type {
  LeaseModelHostOptions,
  ModelHostStatus,
  ReleaseModelHostResult,
} from "./providers/model-host.js";
export { ensureModel, fits, modelState } from "./providers/llama-lifecycle.js";
export type {
  EnsureModelResult,
  FitsResult,
  LlamaModelLifecycleOptions,
  LlamaModelState,
} from "./providers/llama-lifecycle.js";
export { clearLlamaModels } from "./providers/llama-clean.js";
export type {
  ClearLlamaModelsOptions,
  ClearLlamaModelsResult,
  ClearedModelFile,
} from "./providers/llama-clean.js";
export {
  defaultLlamaRuntimeDirectory,
  importNodeLlamaCpp,
  nodeLlamaCppStatus,
  resetRuntimeInstall,
} from "./providers/llama-install.js";
export type {
  RuntimeInstallOptions,
  RuntimeStatus,
} from "./providers/llama-install.js";

// Process seam
export { realExec } from "./exec.js";

// Completion
export { completeJSONShared, completeValidatedJSON, validatorFor } from "./complete.js";
export type {
  CompleteValidatedOptions,
  InferenceRun,
} from "./complete.js";

// Cache
export { JsonCache, buildCacheKey, sha256 } from "./cache.js";

// Cost
export { PRICE_TABLE, costOfRuns, costOfUsage, pricingFor } from "./cost.js";
export type { Pricing } from "./cost.js";

// LLM-as-judge
export { VERDICT_SCHEMA } from "./judge/types.js";
export type {
  ConsensusResult,
  JudgeRun,
  JudgeVerdict,
  Match,
  Zone,
} from "./judge/types.js";
export { computeConsensus } from "./judge/consensus.js";
export { DEFAULT_ZONES, zoneFor } from "./judge/zones.js";
export type { ZoneThresholds } from "./judge/zones.js";
export {
  judge,
  resetTemperatureWarning,
  runEnsemble,
} from "./judge/ensemble.js";
export type { EnsembleOptions } from "./judge/ensemble.js";

// Speech — local text-to-speech with Kokoro, phonemized without GPL code (ADR 01021)
export {
  DEFAULT_VOICE,
  KOKORO_VOICES,
  defaultSpeechRuntime,
  synthesize,
} from "./speech/synthesize.js";
export type {
  SpeechQuality,
  SpeechRuntime,
  SynthesizeRequest,
  SynthesizeResult,
} from "./speech/synthesize.js";
export type { Guess } from "./speech/phonemize.js";
export {
  BUILTIN_PRONUNCIATIONS,
  mergePronunciations,
  validatePronunciations,
} from "./speech/pronunciations.js";
export type { Pronunciation, Pronunciations } from "./speech/pronunciations.js";
export { SPEECH_FILES, defaultSpeechDirectory } from "./speech/models.js";
