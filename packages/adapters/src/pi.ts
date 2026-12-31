import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import type { HarnessAdapter, RunReq, JudgeReq, RunMode, StructuredRun, ExecutionTraceV1 } from "@skill-harness/core";
import { runPiJson } from "./pi-json.js";
import { priceSubjectUsage } from "./model-pricing.js";
import { exec, onPath, envNum, piQualification, piQualificationFailure, withProviderFailure, withExecutionFailure } from "@skill-harness/core";

const PI_TIMEOUT_MS = envNum("PI_TIMEOUT_MS", 300_000);

// Only the paired evaluator opts in. Never take an extension path from a
// skill, a case or a model. Git and npm installations ship the same filter.
function trialContextFlags(prompt: string) {
  if (!prompt.trim() || /^\s*[@-]/.test(prompt))
    throw new Error("Paired tasks require a literal message");
  const filter = fileURLToPath(new URL("../../skill-harness/pair-context.mjs", import.meta.url));
  if (createHash("sha256").update(readFileSync(filter)).digest("hex") !==
      "aaeca42fd94afac59ff7a46205dd6d45422f341080a7e061f6eaeeb8d18fd9d4")
    throw new Error("Paired prompt filter unavailable");
  return ["--no-prompt-templates", "--extension", filter,
    "--system-prompt", "You are an assistant in a controlled evaluation. No tools are available."];
}

/**
 * A command line holds 32,767 characters on Windows and 128 KiB per argument on
 * Linux. A judge prompt carries a whole transcript, and a skill can be long, too:
 * the start failed with "spawn ENAMETOOLONG" after the subject was paid for.
 */
const LINE_ROOM = process.platform === "win32" ? 30_000 : 120_000;
const lineLength = (args: string[]) =>
  args.reduce((sum, arg) => sum + Buffer.byteLength(arg) + (arg.match(/["\\]/g)?.length ?? 0) + 3, 0);

/**
 * Start Pi with this message. What does not fit into the command line goes around
 * it, in the two ways Pi offers: the message through standard input, the text for
 * the system prompt through a file that the option names. Pi takes a message that
 * starts with "-" or "@" for an option or a file, so it goes through standard input,
 * too. There Pi drops the white space at both ends.
 */
async function withMessage<T>(args: string[], message: string, start: (args: string[], stdin?: string) => Promise<T>): Promise<T> {
  if (!/^[@-]/.test(message) && lineLength([...args, message]) <= LINE_ROOM) return start([...args, "-p", message]);
  const append = args.indexOf("--append-system-prompt") + 1;
  if (!append || lineLength(args) <= LINE_ROOM) return start([...args, "-p"], message);
  const dir = mkdtempSync(join(tmpdir(), "sc-pi-prompt-"));
  try {
    const file = join(dir, "append.md");
    writeFileSync(file, args[append], { mode: 0o600 });
    return await start([...args.slice(0, append), file, ...args.slice(append + 1), "-p"], message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function subjectVersionFailure(version: string | null, expected: string | null | undefined): string | null {
  return piQualificationFailure(version) ?? (expected !== undefined && version !== expected
    ? `Pi ${version ?? "unknown"} differs from the run's recorded Pi ${expected ?? "unknown"}; execution refused before spawn`
    : null);
}

// Until judgments retain their own CLI provenance, patch acceptance is subject-only.
function judgeVersionFailure(version: string | null): string | null {
  return piQualificationFailure(version) ?? (piQualification(version)?.status === "patch"
    ? `Pi ${version}: judge requires an exactly qualified Pi release; patch judge provenance is not recorded`
    : null);
}

/**
 * stderr fragments that mean the provider refused the request, so the run measured
 * nothing about the model. Substring matching on a message pi passes through from
 * the provider — deliberately narrow: a stderr line we cannot classify stays an
 * ordinary non-zero exit, because calling a real model failure "infrastructure"
 * would hide a regression.
 */
const PROVIDER_STDERR_SIGNATURES = [
  "invalidated oauth token",
  "invalid_api_key",
  "insufficient_quota",
];

function providerStderr(stderr: string): string | null {
  const hay = stderr.toLowerCase();
  return PROVIDER_STDERR_SIGNATURES.some((sig) => hay.includes(sig)) ? stderr.trim() : null;
}

/**
 * Refuse to hand pi a skill dir it will silently ignore.
 *
 * Measured on pi 0.83.0: `pi --skill /nonexistent/skilldir -p "hi"` answers
 * normally and exits 0. So a wrong path does not fail a run — it turns every
 * scenario into a no-skill baseline that still looks like a result. Two full waves
 * in the reference corpus scored ≈ their naked-model baseline before a
 * contradictory failure mix gave it away.
 *
 * Returns the ABSOLUTE dir: `discover()` builds `join(root, name)`, so
 * `--skills .` yields a relative path, and pi runs in a neutral cwd of the
 * harness's choosing — a relative `--skill` resolved there points at nothing,
 * which is precisely the case pi swallows.
 */
function requireSkillDir(skillDir: string, mode: RunMode): string {
  const abs = resolve(skillDir);
  const md = join(abs, "SKILL.md");
  const isDir = existsSync(abs) && statSync(abs).isDirectory();
  if (!isDir || !existsSync(md)) {
    throw new Error(
      `mode=${mode} needs a skill directory with a SKILL.md, but ${abs} ${isDir ? "has none" : "is not a directory"}` +
        (abs === skillDir ? "" : ` (given \`${skillDir}\`, resolved against ${process.cwd()})`) +
        ` — pi accepts \`--skill <nonexistent>\` silently (exit 0, a normal answer, no skill in context),` +
        ` so this run would measure a model with no skill and report it as a result.`,
    );
  }
  return abs;
}

/**
 * Skill-activation flags for a given run mode.
 *
 * `green` asks pi to activate the skill and is therefore only as good as pi's
 * delivery: 0.80.x wrapped the prompt with the skill body, 0.83.0 discloses the
 * description and loads the body on demand ("models don't always do this" — pi's
 * own docs). `force` puts SKILL.md in the system prompt, which no pi version has
 * made conditional. Both are checked the same way, because the failure being
 * prevented — a skill dir that isn't there — costs a whole wave either way.
 */
function skillFlags(mode: RunMode, skillDir: string, boundRaw?: string): string[] {
  switch (mode) {
    case "red":
      return ["--no-skills"];
    case "green":
      return ["--skill", requireSkillDir(skillDir, mode)];
    case "force": {
      requireSkillDir(skillDir, mode);
      const body = boundRaw ?? readFileSync(join(resolve(skillDir), "SKILL.md"), "utf8");
      return ["--no-skills", "--append-system-prompt", body];
    }
  }
}

/**
 * Extension flags. `--no-extensions` is ALWAYS present (it already was), and each
 * declared path is added with `--extension`.
 *
 * Measured on pi 0.83.0: `--no-extensions --extension <path>` loads exactly the
 * declared extension and nothing discovered, even with `-a` project-local trust
 * active. Paths are resolved by the caller; a relative one handed to a child
 * process running in a neutral cwd would silently resolve to nothing — the same
 * class of failure as the `--skill` incident.
 */
function extensionFlags(extensions: string[] | undefined): string[] {
  if (!extensions || extensions.length === 0) return [];
  return extensions.flatMap((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) {
      throw new Error(
        `env.extensions names ${abs}, which does not exist — pi would start without it and the ` +
          `scenario would silently test an agent with no subagent tool at all.`,
      );
    }
    return ["--extension", abs];
  });
}

function header(turnNo: number, total: number, text: string): string {
  const label = total === 1 ? "USER" : `USER (turn ${turnNo}/${total})`;
  return `>>> ${label}:\n${text}\n`;
}

export const piAdapter: HarnessAdapter = {
  name: "pi",
  preferStructured: true,

  available() {
    return Promise.resolve(onPath("pi"));
  },

  /**
   * `pi --version` (it prints a bare version, e.g. `0.83.0`), recorded in
   * results.yaml as `harness_cli_version`.
   *
   * Null on any failure — a non-zero exit, empty output, or pi missing entirely.
   * The probe never fabricates a version. Fresh subject execution refuses an
   * unavailable or unqualified result before starting the model.
   */
  async version(options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<string | null> {
    try {
      const r = await exec("pi", ["--version"], { timeoutMs: 30_000, ...options });
      const line = r.stdout.split("\n")[0]?.trim() ?? "";
      if (r.code !== 0 || line === "") return null;
      // Tolerate a future `pi 1.2.3` / `pi version 1.2.3` shape without losing the
      // bare `0.83.0` one: keep the first version-looking token, else the line.
      return /\d+\.\d+\.\d+\S*/.exec(line)?.[0] ?? line;
    } catch {
      return null;
    }
  },

  /**
   * Run a scenario through pi. Single turn → --no-session -p. Multi turn → a
   * shared --session-dir, -c on every turn after the first. Returns a transcript
   * interleaving user turns with assistant output.
   */
  async run(req: RunReq): Promise<string> {
    const common = [
      "--no-context-files",
      "--no-extensions",
      ...extensionFlags(req.extensions),
      ...(req.tools === undefined ? [] : req.tools.length ? ["--tools", req.tools.join(",")] : ["--no-tools", "--no-mcp"]),
      "--provider",
      req.model.provider,
      "--model",
      req.model.model,
      ...(req.model.thinking ? ["--thinking", req.model.thinking] : []),
    ];
    const flags = req.systemPromptFile
      ? ["--no-skills", "--append-system-prompt", readFileSync(req.systemPromptFile, "utf8")]
      : skillFlags(req.mode, req.skillDir);
    const env = req.armEnv ? { ...process.env, ...req.armEnv } : undefined;
    let expectedPiVersion = req.expectedPiVersion;
    const total = req.turns.length;
    const parts: string[] = [];
    // The arm's env, merged over the harness's own — undefined (not `process.env`)
    // when there is none, so `exec`'s `env: opts.env ?? process.env` inherits
    // normally and the control arm is unaffected.

    // Collected across turns and written by `withProviderFailure` into the
    // transcript PREAMBLE at the end, never inline after an assistant turn: the
    // preamble is the only region of the transcript the model provably cannot
    // reach, and a marker anywhere else is forgeable by a model that types the
    // words (which would convert a FAIL into ERROR and mute the judge forever).
    let providerFailure: string | null = null;

    const session = total === 1 ? null : mkdtempSync(join(tmpdir(), "sc-pi-session-"));
    for (let i = 0; i < total; i++) {
      const turnFlags = session === null ? ["--no-session"]
        : i === 0 ? ["--session-dir", session] : ["--session-dir", session, "-c"];
      const args = [...flags, ...common, ...turnFlags];
      const piVersion = await this.version!({ cwd: req.cwd, env });
      const failure = subjectVersionFailure(piVersion, expectedPiVersion);
      if (failure) return withProviderFailure(withExecutionFailure(parts.join("\n"), failure), providerFailure);
      // Direct adapter callers may omit the recorded identity; bind later turns
      // to the first qualified selection in that case.
      if (expectedPiVersion === undefined) expectedPiVersion = piVersion;
      const r = await withMessage(args, req.turns[i], (args, stdin) =>
        exec("pi", args, { cwd: req.cwd, timeoutMs: PI_TIMEOUT_MS, env, ...(stdin === undefined ? {} : { stdin }) }));
      parts.push(header(i + 1, total, req.turns[i]));
      parts.push(`<<< ASSISTANT:\n${r.stdout.trim()}\n`);
      if (r.code !== 0) {
        const provider = providerStderr(r.stderr);
        // First failure wins, same as the structured path: the turns after an
        // outage are downstream of it, not independent evidence.
        if (provider && providerFailure === null) providerFailure = provider;
        if (!provider) parts.push(`[pi exited ${r.code}${total === 1 ? "" : ` on turn ${i + 1}`}]\n${r.stderr.trim()}\n`);
      }
    }
    return withProviderFailure(parts.join("\n"), providerFailure);
  },

  /**
   * Structured run: same flags, same turn loop, plus `--mode json` and a trace
   * per turn.
   *
   * Shares `skillFlags` and the turn structure with `run()` on purpose — if the
   * two drifted, a trace-gated scenario would be measuring a different delivery
   * than an ungated one, and the gate would be attesting to the wrong execution.
   *
   * The transcript is rebuilt from each turn's final assistant message rather
   * than read from stdout; fixture-backed parity tests pin the expected output.
   */
  async runStructured(req: RunReq): Promise<StructuredRun> {
    if (req.trialContext && (req.mode !== "force" || req.tools?.length !== 0 || req.turns.length !== 1 ||
        req.systemPromptFile || req.extensions?.length || req.armEnv))
      throw new Error("Invalid paired assessment context");
    const common = [
      ...(req.trialContext ? trialContextFlags(req.turns[0]) : []),
      "--no-context-files",
      "--no-extensions",
      ...extensionFlags(req.extensions),
      ...(req.tools === undefined ? [] : req.tools.length ? ["--tools", req.tools.join(",")] : ["--no-tools", "--no-mcp"]),
      "--provider",
      req.model.provider,
      "--model",
      req.model.model,
      ...(req.model.thinking ? ["--thinking", req.model.thinking] : []),
    ];
    const flags = req.systemPromptFile
      ? ["--no-skills", "--append-system-prompt", readFileSync(req.systemPromptFile, "utf8")]
      : skillFlags(req.mode, req.skillDir);

    const env = req.armEnv ? { ...process.env, ...req.armEnv } : undefined;
    let expectedPiVersion = req.expectedPiVersion;
    const total = req.turns.length;
    const traces: ExecutionTraceV1[] = [];
    const parts: string[] = [];
    const session = total === 1 ? null : mkdtempSync(join(tmpdir(), "sc-pi-session-"));
    let providerFailure: string | null = null;
    let executionFailure: string | null = null;
    // Same merge as `run()`: undefined when the arm carries no env, so `spawn`
    // (which treats `undefined` as "inherit") leaves the control arm untouched.

    for (let i = 0; i < total; i++) {
      const turnFlags =
        session === null
          ? ["--no-session"]
          : i === 0
            ? ["--session-dir", session]
            : ["--session-dir", session, "-c"];
      const args = [...flags, ...common, "--mode", "json", ...turnFlags];

      const piVersion = await this.version!({ cwd: req.cwd, env });
      executionFailure = subjectVersionFailure(piVersion, expectedPiVersion);
      if (executionFailure) break;
      if (expectedPiVersion === undefined) expectedPiVersion = piVersion;
      const r = await withMessage(args, req.turns[i], (args, stdin) => runPiJson({
          args,
          stdin,
          cwd: req.cwd,
          timeoutMs: PI_TIMEOUT_MS,
          piVersion,
          subject: req.model,
          scenarioId: req.scenarioId ?? "(unknown)",
          mode: req.mode,
          rep: req.rep ?? 0,
          turn: i,
          homeDir: homedir(),
          env,
        }));

      // A stream with no terminal events at all is not evidence of a clean run.
      // Fail loudly here rather than let an empty trace satisfy a `forbid_calls`
      // gate — "the model called nothing" and "we recorded nothing" must not
      // reach the scorer looking the same.
      // A settled stream can still end in error/abort, and exit zero is not
      // terminal success. Preserve the trace and a durable preamble so an
      // ungated run or later grade cannot turn unavailable delivery into PASS.
      if (r.trace.final_status !== undefined &&
          (r.trace.final_status !== "complete" || r.trace.capture_errors?.length || r.code !== 0)) {
        executionFailure = `Pi ${piVersion} turn ${i + 1}/${total}: final delivery ${r.trace.final_status}` +
          ` (exit ${r.code}); ${r.trace.capture_errors?.join("; ") || "successful process completion was not established"}`;
      }
      if (!r.isComplete && !executionFailure) {
        throw new Error(
          `pi --mode json produced no terminal events for turn ${i + 1}/${total}` +
            ` (exit ${r.code}${r.malformedLines ? `, ${r.malformedLines} malformed line(s)` : ""})` +
            (r.stderr.trim() ? `: ${r.stderr.trim()}` : ""),
        );
      }

      // Recorded here, written into the transcript preamble by
      // `withProviderFailure` below — not just returned on `providerFailure`: the
      // artifact on disk is the only thing a later `grade`/`regrade` call ever
      // reads (see `judgeOneRep` in core/regrade.ts), and the structured path
      // exits 0 while carrying the evidence, so a field a re-judge never sees
      // leaves it unrecoverable from the saved transcript.
      // The qualified settlement contract can prove a successful retry. An
      // earlier transport diagnostic alone must not override that final result.
      if (providerFailure === null && r.providerFailure && r.trace.final_status !== "complete") {
        providerFailure = r.providerFailure;
      }
      const pricedTrace = priceSubjectUsage(r.trace);
      traces.push(pricedTrace);
      parts.push(header(i + 1, total, req.turns[i]));
      parts.push(`<<< ASSISTANT:\n${pricedTrace.final_text}\n`);
      if (r.code !== 0) parts.push(`[pi exited ${r.code} on turn ${i + 1}]\n${r.stderr.trim()}\n`);
      if (executionFailure || providerFailure) break;
    }

    return {
      transcript: withProviderFailure(withExecutionFailure(parts.join("\n"), executionFailure), providerFailure),
      traces,
      ...(providerFailure ? { providerFailure } : {}),
      ...(executionFailure ? { executionFailure } : {}),
    };
  },

  async judgeStructured(req: JudgeReq) {
    if (req.model.provider === "claude-code") throw new Error("judge provider `claude-code` was removed");
    const version = await this.version!({ cwd: req.cwd });
    const unqualified = judgeVersionFailure(version);
    if (unqualified) return { raw: `[judge error: ${unqualified}]` };
    const args = ["--no-skills", "--no-context-files", "--no-extensions", "--no-session", "--no-tools", "--no-mcp",
      ...(req.trialContext ? [...trialContextFlags(req.prompt), "--append-system-prompt", "Grade only the supplied material."] : []),
      "--provider", req.model.provider, "--model", req.model.model,
      ...(req.model.thinking ? ["--thinking", req.model.thinking] : []), "--mode", "json"];
    const result = await withMessage(args, req.prompt, (args, stdin) => runPiJson({ args, stdin, cwd: req.cwd, timeoutMs: PI_TIMEOUT_MS, piVersion: version,
      subject: req.model, scenarioId: "(judge)", mode: "red", rep: 0, turn: 0, homeDir: homedir() }));
    const complete = result.code === 0 && result.isComplete && result.trace.final_status === "complete";
    const errDetail = result.providerFailure
      ? `[judge error: provider failure — ${result.providerFailure}]`
      : `[judge error: Pi final delivery ${result.trace.final_status}; exit ${result.code}] ${result.stderr.trim()}`;
    return { raw: complete ? result.trace.final_text : errDetail,
      observation: result.trace.call ? { ...result.trace.call, status: complete ? "complete" as const : "error" as const } : undefined };
  },

  /** Judge only the supplied evidence: no tools, MCP, skills, context files, extensions or session. */
  async judge(req: JudgeReq): Promise<string> {
    if (req.model.provider === "claude-code") {
      throw new Error("judge provider `claude-code` was removed; configure a Pi provider such as `openai-codex`");
    }
    const unqualified = judgeVersionFailure(await this.version!({ cwd: req.cwd }));
    if (unqualified) return `[judge error: ${unqualified}]`;
    const args = [
      "--no-skills",
      "--no-context-files",
      "--no-extensions",
      "--no-session",
      "--no-tools",
      "--no-mcp",
      "--provider",
      req.model.provider,
      "--model",
      req.model.model,
      ...(req.model.thinking ? ["--thinking", req.model.thinking] : []),
    ];
    const r = await withMessage(args, req.prompt, (args, stdin) =>
      exec("pi", args, { cwd: req.cwd, timeoutMs: PI_TIMEOUT_MS, ...(stdin === undefined ? {} : { stdin }) }));
    // Surface failures: pi writes provider errors (auth, out-of-credits) to stderr
    // and exits non-zero with empty stdout. Pass them through so grading can report.
    if (r.code !== 0 || (r.stdout.trim().length === 0 && r.stderr.trim())) {
      return `[judge error: pi exited ${r.code}] ${r.stderr.trim()}`;
    }
    return r.stdout;
  },
};
