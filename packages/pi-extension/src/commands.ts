import { existsSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { loadSpec, regradeRun, writtenResultsDigest, readResults, parseModelRef, withThinking, recordedJudgeOrDefault, assertJudgeAllowed, type HarnessAdapter, computeCoverage, formatCoverage, summarizeRun, runSummaryLines } from "@skill-harness/core";
import type { HarnessDashboard } from "./dashboard.js";
import { taskEvaluationAdapter } from "./task-evaluation.js";
import { getAdapter } from "@skill-harness/adapters";
import { serveReview, type ServeHandle } from "@skill-harness/cli/serve";
import { resolveSkillLocation, runViaExtension, withEvaluationGuard } from "./runner.js";
import { handleAuthoringCommand } from "./authoring.js";

/**
 * Minimal structural stand-in for `@earendil-works/pi-coding-agent`'s
 * `ExtensionAPI`/command-handler `ctx` — that package is a peer dependency
 * only (not installed in this workspace; see packages/pi-extension/package.json),
 * so importing its types here would fail module resolution under `tsc -b`.
 * Only the subset actually used is modeled. This is intentional and
 * permanent, not a placeholder pending Task 7: pi is never installed in this
 * workspace, pi supplies the real `ExtensionAPI` type at runtime, and the
 * esbuild bundle marks `@earendil-works/*` external (see build.mjs), so this
 * structural type only needs to satisfy `tsc -b` here.
 */
export interface ExtensionAPI {
  events?: { on(channel: string, handler: (data: unknown) => void): () => void; emit?(channel: string, data: unknown): void };
  registerCommand(name: string, def: { description: string; handler: (args: string, ctx: CmdCtx) => Promise<void> }): void;
  registerTool(tool: unknown): void;
  on(event: "session_shutdown" | "session_start" | "session_switch" | "session_tree" | "session_fork" | "model_select", handler: (event?: unknown, ctx?: CmdCtx) => Promise<void> | void): void;
  on(event: "input", handler: (event: { source: string; text: string; images?: unknown[] }, ctx: CmdCtx) => void): void;
  on(event: "before_agent_start", handler: (event?: { prompt?: unknown }, ctx?: CmdCtx) => void): void;
  on(event: "tool_result", handler: (event?: { toolName?: string; input?: Record<string, unknown>; isError?: boolean }, ctx?: CmdCtx) => void): void;
  on(event: "context", handler: (event: { messages: unknown[] }, ctx: CmdCtx) => Promise<{ messages: unknown[] } | void>): void;
  appendEntry?(type:string,data:unknown):void;
  sendUserMessage?(content: string, options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }): void;
  getActiveTools?(): string[];
}

export interface NativeClassifierModel {
  type: "classifier"; provider: string; id: string; api: string;
  [key: string]: unknown;
}
export interface CmdCtx {
  mode?: string;
  isProjectTrusted?(): boolean;
  signal?: AbortSignal;
  model?: { provider: string; id: string };
  modelRegistry?: {
    find?(provider: string, model: string): { id: string; provider: string; api?: string; baseUrl?: string } | undefined;
    getProviderAuthStatus?(provider: string): { configured: boolean };
    getApiKeyForProvider?(provider: string): Promise<string | undefined>;
    getModelsOfType?(type: "classifier"): readonly NativeClassifierModel[];
    classify?(model: NativeClassifierModel, context: unknown, options: {
      signal: AbortSignal; maxRetries: number; apiKey?: string;
      transformHeaders(headers: Record<string, unknown>): Promise<Record<string, unknown>>;
    }): Promise<unknown>;
  };
  sessionManager?: { getSessionId():string; getEntries?(): readonly { type: string; customType?: string; data?: unknown }[] };
  cwd: string;
  hasUI: boolean;
  ui: {
    notify(msg: string, level?: "info" | "warning" | "error"): void;
    setStatus?(key: string, msg: string): void;
    /** Interactive primitives, present only in the TUI. */
    select?(prompt: string, choices: string[]): Promise<string | number | null | undefined>;
    input?(prompt: string, initial?: string): Promise<string | null>;
    editor?(prompt: string, initial: string): Promise<string | null>;
    confirm?(title: string, message?: string): Promise<boolean>;
  };
}

const USAGE = "usage: /skill-harness create <idea> | author [name] | run [skill] [--specs root] [--model p/m] [--thinking LEVEL] [--judge-thinking LEVEL] [--reps N] [--mode red|green|force] [--only A1,A2] [--canary] [--judge p/m] | judge [run-dir] [--judge p/m] | review [skill] | coverage [skill]";

/** Minimal arg tokenizer: subcommand + positional args + `--key value` flags. A flag with no following value (or one followed by another `--flag`) is left unset, so callers' `?? default` fallbacks apply. */
function parse(argstr: string): { sub: string; positional: string[]; flags: Record<string, string> } {
  // Commands receive one raw string, unlike CLI argv. Preserve quoted repo paths.
  const tokens: string[] = [];
  let token = "", quote: string | undefined, started = false;
  for (const char of argstr) {
    if (quote) { if (char === quote) quote = undefined; else token += char; }
    else if (char === '"' || char === "'") { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) { tokens.push(token); token = ""; started = false; } }
    else { token += char; started = true; }
  }
  if (quote) throw new Error("Unclosed quote in /skill-harness command");
  if (started) tokens.push(token);
  const [sub = "", ...rest] = tokens;
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        // A bare `--flag` is presence, recorded as "". It used to be dropped
        // entirely, which silently ignored boolean flags like `--canary` — the
        // worst outcome for a flag whose whole job is to refuse a bad run.
        flags[key] = "";
      }
    } else {
      positional.push(tok);
    }
  }
  return { sub, positional, flags };
}

/** Emit a line to the session UI when available, else stdout (print/json/-p mode has ctx.hasUI === false). */
function say(ctx: CmdCtx, msg: string, level: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(msg, level);
  else console.log(msg);
}

export async function handleSkillCheck(
  argstr: string,
  ctx: CmdCtx,
  opts?: { adapter?: HarnessAdapter; assetsDir?: string; dashboard?: HarnessDashboard }
): Promise<ServeHandle | void> {
  const { sub, positional, flags } = parse(argstr);
  const retired = sub === "run"
    ? ["affected"]
    : sub === "judge"
      ? ["auto-rejudge", "secondary-judge", "tie-break-judge"]
      : [];
  const retiredFlag = retired.find((flag) => Object.hasOwn(flags, flag));
  if (retiredFlag) throw new Error(`--${retiredFlag} was removed; this command refuses to silently run with different behavior`);
  if (sub === "run" || sub === "judge") {
    const supported = sub === "run"
      ? ["specs", "model", "thinking", "judge-thinking", "reps", "mode", "only", "canary", "judge"]
      : ["judge", "judge-thinking"];
    const unsupported = Object.keys(flags).find(flag => !supported.includes(flag));
    if (unsupported !== undefined) {
      const guidance = sub === "judge"
        ? "Use the CLI: skill-harness grade <run-dir> [--only A1,A2] [--out NEW_DIR] [--spec path]."
        : "Use skill-harness run --help for CLI options.";
      throw new Error(`Unsupported flag --${unsupported} for /skill-harness ${sub}; no evaluation started. ${guidance}`);
    }
  }
  const adapter = opts?.adapter;
  const nowIso = () => new Date().toISOString();

  if (sub === "run") {
    const only = Object.hasOwn(flags, "only") ? flags.only.split(",").map(id => id.trim()) : undefined;
    if (only && (only.some(id => !id) || new Set(only).size !== only.length)) {
      throw new Error("--only requires a nonempty, unique comma-separated scenario ID list");
    }
    const { skillDir, specPath } = resolveSkillLocation(ctx.cwd, positional[0], flags.specs || process.env.SKILL_HARNESS_SPECS);
    const execute = () => runViaExtension({
      skillDir, specPath,
      // `|| undefined`: a valueless `--model` / `--mode` must fall back to the
      // default rather than pass "" down as if it were a token.
      model: flags.model || undefined,
      thinking: flags.thinking, judgeThinking: flags["judge-thinking"],
      reps: flags.reps ? Number(flags.reps) : undefined,
      mode: (flags.mode || undefined) as "red" | "green" | "force" | undefined,
      only,
      canary: flags.canary !== undefined && flags.canary !== "false",
      adapter,
      judge: flags.judge || undefined,
      timestamp: nowIso(),
      log: (m) => { if (ctx.hasUI) ctx.ui.setStatus?.("skill-harness", m); }, // live footer only in TUI
    });
    const card = opts?.dashboard ? await opts.dashboard.run(ctx, execute, card => card.summary, { digest: card => card.resultsSha256 }) : await execute();
    say(ctx, `${card.skill} ${card.grade.letter} (${card.grade.pct}%) ${card.grade.ship ? "SHIP" : "NOT READY"}`, card.grade.ship ? "info" : "warning");
    for (const line of card.summaryLines ?? []) say(ctx, line);
    for (const s of card.scenarios) say(ctx, `  ${s.id}: ${s.suspect ? "?" : s.verdict}`);
    if (card.failedTranscripts.length) say(ctx, `failed transcripts:\n${card.failedTranscripts.join("\n")}`);
    return;
  }

  if (sub === "judge") {
    const runDir = resolve(ctx.cwd, positional[0] ?? ".");
    // derive the spec from the RUN DIR's own skill (results are at <skillDir>/tests/results/<tag>/<ts>/),
    // mirroring cmdGrade in cli.ts — NOT from cwd, which could be a different skill.
    const testsDir = dirname(dirname(dirname(runDir))); // <skillDir>/tests
    const spec = loadSpec(join(testsDir, "specification.yaml"));
    // Re-judge with the run's RECORDED judge + harness (parity with cmdGrade,
    // the same block in cli.ts's cmdGrade — NOT from cwd, which could be a different skill.
    // An explicit --judge flag wins; absent or retired recorded judges use the Pi default.
    const prev = existsSync(join(runDir, "results.yaml")) ? readResults(runDir) : null;
    const resolvedRecordedJudge = flags.judge ? undefined : recordedJudgeOrDefault(prev?.judge);
    const judge = withThinking(flags.judge ? parseModelRef(flags.judge) : resolvedRecordedJudge!.judge, flags["judge-thinking"]);
    if (resolvedRecordedJudge?.migratedFrom) {
      say(ctx, `recorded judge ${resolvedRecordedJudge.migratedFrom.provider}:${resolvedRecordedJudge.migratedFrom.model} was removed; re-judging through Pi with ${judge.provider}:${judge.model}`, "warning");
    }
    assertJudgeAllowed(judge, {
      source: flags.judge ? "--judge" : prev?.judge ? "the run's recorded judge" : "the default judge",
    });
    const resolvedAdapter = adapter ?? getAdapter(prev?.harness ?? "pi");
    const execute = () => withEvaluationGuard(() => regradeRun({
      runDir, spec, adapter: taskEvaluationAdapter(resolvedAdapter),
      judge, specDir: testsDir, now: nowIso,
    }));
    const results = opts?.dashboard ? await opts.dashboard.run(ctx, execute, summarizeRun, { kind: "regrade", digest: writtenResultsDigest }) : await execute();
    say(ctx, `re-judged ${runDir}: ${results.effective_grade.letter} (${results.effective_grade.pct}%)`);
    for (const line of runSummaryLines(results)) say(ctx, line);
    return;
  }

  if (sub === "coverage") {
    const { skillDir, specPath } = resolveSkillLocation(ctx.cwd, positional[0], flags.specs || process.env.SKILL_HARNESS_SPECS);
    const spec = loadSpec(specPath);
    const specDir = dirname(specPath);
    const report = computeCoverage({
      specDir,
      scenarios: spec.scenarios,
      baseFiles: [relative(specDir, join(skillDir, "SKILL.md")).split("\\").join("/")],
    });
    say(ctx, formatCoverage(report, spec.skill), report.broken.length ? "warning" : "info");
    return;
  }

  if (sub === "review") {
    const { specPath } = resolveSkillLocation(ctx.cwd, positional[0], flags.specs || process.env.SKILL_HARNESS_SPECS);
    const spec = loadSpec(specPath);
    const handle = await serveReview({
      skillDir: dirname(dirname(specPath)), skillName: spec.skill, port: 0, open: false, adapter,
      assetsDir: opts?.assetsDir, // threaded from index.ts via the closure, never off ctx
    });
    say(ctx, `review server: http://127.0.0.1:${handle.port}/`);
    return handle; // index.ts registers a session_shutdown to close it
  }

  say(ctx, USAGE);
}

let reviewHandle: ServeHandle | null = null;

/** Close any running review server (called from index.ts's session_shutdown). */
export function closeReview(): void {
  reviewHandle?.close();
  reviewHandle = null;
}

export function registerCommand(pi: ExtensionAPI, assetsDir?: string, dashboard?: HarnessDashboard, trial?: (args: string, ctx: CmdCtx) => Promise<void>): void {
  pi.registerCommand("skill-harness", {
    description: "Create a skill with Pi, author evaluations, run, judge, and review",
    handler: async (args, ctx) => {
      if (trial && /^(trial|pair)(?:\s|$)/.test(args.trim())) return trial(args, ctx);
      if (/^(?:create|author)(?:\s|$)/.test(args.trim())) return handleAuthoringCommand(pi, args, ctx);
      const h = await handleSkillCheck(args, ctx, { assetsDir, dashboard });
      if (h) { reviewHandle?.close(); reviewHandle = h; } // keep the latest review server for shutdown cleanup
    },
  });
}
