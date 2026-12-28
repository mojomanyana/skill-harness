import type { ExecutionTraceV1 } from "../capture-trace-types.js";

export type RunMode = "red" | "green" | "force";

/** A provider+model pair, e.g. { provider: "fireworks", model: "accounts/.../deepseek-v4-pro" }. */
export interface ModelRef {
  provider: string;
  model: string;
  /** Explicit requested Pi effort. Missing means unspecified, never an observed default. */
  thinking?: ThinkingLevel;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];

/** Keep legacy model suffixes opaque; Pi owns exact model resolution. */
export function withThinking(model: ModelRef, value?: string): ModelRef {
  if (value === undefined) return model;
  if (!THINKING_LEVELS.includes(value as ThinkingLevel)) throw new Error(`Unsupported Pi thinking level: ${value}; choose ${THINKING_LEVELS.join(", ")}`);
  if (THINKING_LEVELS.some(level => model.model.endsWith(`:${level}`)))
    throw new Error("Choose either a legacy model thinking suffix or --thinking/--judge-thinking, not both");
  return { ...model, thinking: value as ThinkingLevel };
}

/** Exact requested conditions, including unknown fields: never silently pool settings. */
export function modelProfileKey(model: ModelRef): string {
  return JSON.stringify(Object.fromEntries(Object.entries(model).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))));
}
export function sameModelProfile(a: ModelRef, b: ModelRef): boolean {
  return modelProfileKey(a) === modelProfileKey(b);
}
export function modelProfileLabel(model: ModelRef): string {
  return `${model.provider}:${model.model}${model.thinking ? ` [thinking=${model.thinking}]` : " [thinking unspecified]"}`;
}

export interface ModelCallObservation {
  requested: ModelRef;
  /** Distinct assistant-message identities, including reported responseModel differences and unknowns; never copied from the request. */
  observedModels: { provider: string | null; model: string | null }[];
  /** Pi JSON assistant metadata does not report the effective effort. */
  effectiveThinking: null;
  status: "complete" | "error" | "unknown";
  usage: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null };
  usageCoverage: { assistantMessages: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
}
export interface StructuredJudge { raw: string; observation?: ModelCallObservation }

/** Parse a `provider:model` or Pi-native `provider/model` token. */
export function parseModelRef(token: string): ModelRef {
  const colon = token.indexOf(":");
  const slash = token.indexOf("/");
  let i = -1;
  if (colon >= 0 && (slash < 0 || colon < slash)) i = colon;
  else if (slash >= 0) i = slash;
  if (i < 0) {
    throw new Error(`model must be \`provider/model\` or \`provider:model\` (got \`${token}\`)`);
  }
  const provider = token.slice(0, i).trim();
  const model = token.slice(i + 1).trim();
  if (!provider || !model) {
    throw new Error(`model must be \`provider/model\` or \`provider:model\` (got \`${token}\`)`);
  }
  return { provider, model };
}

/** Stable, filesystem-safe slug for a model ref (used in run-dir names). */
export function modelSlug(ref: ModelRef): string {
  return `${ref.provider}-${ref.model}${ref.thinking ? `--thinking-${ref.thinking}` : ""}`.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

export type PromptMechanism = "none" | "pi-skill" | "append-system-prompt" | "system-prompt-file";
export interface PromptProvenance {
  capture_version: "prompt-provenance-v1";
  request_index: number;
  raw_sha256: string;
  normalized_sha256: string;
  normalization_rule: "cwd-line-v1";
  bytes: number;
  contract_sha256: string;
  contract_bytes: number;
  contract_occurrences: number;
  mechanism: PromptMechanism;
  status: "PASS" | "NOT-MEASURED" | "ERROR";
  error?: string;
}

export interface RunReq {
  /** Fixed context for a single forced comparison case with tools disabled. */
  trialContext?: true;
  skillDir: string; // abs path to the skill (for --skill / reading SKILL.md)
  model: ModelRef; // provider + model id
  mode: RunMode;
  turns: string[]; // 1 = single-turn; N = multi-turn (carry conversation)
  cwd: string; // neutral dir to run in (avoid repo context bleed)
  /**
   * Abs path to a markdown file to use AS the system prompt, instead of activating
   * skillDir as a skill. Used to test a subagent definition (agents/<name>.md) in the
   * single-shot shape it actually runs in; overrides `mode`'s skill flags.
   */
  systemPromptFile?: string;
  /**
   * Trace metadata, used only by `runStructured`.
   *
   * Optional because `run()` never needs them and every existing caller and test
   * double predates them. A trace with no scenario id is still valid evidence —
   * it just cannot be filed against a scenario. The ADAPTER supplies the
   * fallback (see `pi.ts`); `parseTrace` requires a `scenarioId` and has no
   * default, so a second `runStructured` author must pass one rather than
   * assuming the parser fills it in.
   */
  scenarioId?: string;
  rep?: number;
  /**
   * Absolute paths of pi extensions to load, already resolved by the caller.
   *
   * When present the adapter loads EXACTLY these and disables discovery, so an
   * extension the developer happens to have installed cannot join the test.
   */
  extensions?: string[];
  /** Explicit Pi tool filter; an empty list disables tools. Not OS isolation. */
  tools?: string[];
  /**
   * Extra env for the subject process, from the arm. Merged over `process.env` by
   * the adapter — an arm must be able to add `PI_GRANTS_*` without the harness
   * inheriting a caller's copy of them.
   */
  armEnv?: Record<string, string>;
  /** Recorded run identity; Pi must refuse a different cwd/PATH-selected version before spawn. */
  expectedPiVersion?: string | null;
}

/** A judge request: single prompt, no skills, no session. */
export interface JudgeReq {
  /** Same prompt isolation as the corresponding subject. */
  trialContext?: true;
  model: ModelRef;
  prompt: string;
  cwd: string;
}

/** A structured run: the transcript the judge sees, plus the evidence gates read. */
export interface StructuredRun {
  transcript: string;
  /** One trace per turn — each `pi` invocation emits an independent event stream. */
  traces: ExecutionTraceV1[];
  /**
   * Set when pi failed provider-side (auth, transport) rather than the model
   * answering badly. `run.ts` turns this into ERROR — never a model verdict.
   */
  providerFailure?: string;
  /** Terminal error/abort or missing settlement: unavailable outcome, never a judgeable success. */
  executionFailure?: string;
}

export interface HarnessAdapter {
  name: string;
  /** Prefer structured execution for ordinary runs so subject usage is retained. */
  preferStructured?: boolean;
  available(): Promise<boolean>; // is the CLI on PATH?
  run(req: RunReq): Promise<string>; // returns the full transcript text
  /**
   * Run and additionally return structured execution evidence.
   *
   * Optional, and used ONLY by scenarios that declare trace assertions. Two
   * reasons it is not the default path. Test doubles and any future adapter must
   * keep working without implementing it; and switching every existing scenario
   * onto a different execution mode would be a behavior epoch — the transcript
   * is reconstructed rather than read from stdout, and even a proven-equivalent
   * reconstruction should not be applied to a whole published corpus silently.
   */
  runStructured?(req: RunReq): Promise<StructuredRun>;
  judgeStructured?(req: JudgeReq): Promise<StructuredJudge>;
  judge(req: JudgeReq): Promise<string>; // returns the judge's raw output
  /**
   * The harness CLI's own version, recorded in `results.yaml` as
   * `harness_cli_version`. Null when it cannot be determined — a version this
   * adapter had to guess at is worse than none, because the whole point of the
   * field is to identify which CLI produced a transcript.
   *
   * Optional so a test double or a future adapter need not implement it; callers
   * treat a missing method exactly like a null answer. A qualification probe must
   * use the same cwd and environment as the execution it qualifies.
   */
  version?(options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<string | null>;
}
