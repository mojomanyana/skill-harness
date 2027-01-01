import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import type { Spec, Scenario } from "./spec.js";
import type { HarnessAdapter, ModelRef } from "./adapters/types.js";
import { parseModelRef, sameModelProfile } from "./adapters/types.js";
import { failedCheck, notShownToJudge, prepareJudgePrompt, resolveJudgeReferences, savedText, type JudgeReference, formatJudgeRawReplies, judgeInWorkspace } from "./grade.js";
import {
  findTranscriptFiles, judgeRawPath, repIndexOf, readResults, writeResults, effectiveThreshold, tracePath, diffPath,
  scoreContextFor, rebuildScenarioResult, mergeScenarioMetrics, carryRepObjectives,
  type ScenarioResult, type ResultsFile, type RepJudgmentPanel, completeCriterionVotes,
} from "./results.js";
import { outcomesToResult, normalizeRepOutcome, type RepOutcome } from "./reps.js";
import { appendJournal } from "./journal.js";
import { rubricDigest, personaDigest, RUBRIC_PREFIX, PERSONA_KEY } from "./sources.js";
import { providerFailureFromTranscript, executionFailureFromTranscript } from "./provider-failure.js";
import { loadExecutionFacts, transcriptResponses, type JudgeExecutionFacts } from "./judge-evidence.js";
import { withResourceMonitoring } from "./resource-monitor.js";
import { throwIfProcessAborted } from "./util/process.js";

/**
 * Carry a run's recorded hashes forward, refreshing only the `rubric:` keys this
 * re-grade actually judged under (plus the persona, which applies to all of them).
 *
 * Everything else is preserved deliberately: the transcripts were produced by the old
 * stimulus, so a stimulus hash must stay stale until someone re-runs. `--suspect-only`
 * is why this takes an id list rather than refreshing every rubric key — a re-grade
 * that touched two scenarios must not certify the rubric of the twelve it skipped.
 *
 * No hashes recorded (a pre-`source_hashes` run) stays that way: inventing hashes for
 * a run that never recorded any would claim a coverage it does not have.
 */
export function refreshRubricHashes(
  recorded: Record<string, string> | undefined,
  spec: Spec,
  judgedIds: string[],
  specDir?: string,
  references?: Record<string, JudgeReference[]>,
  refreshPersona = true,
): Record<string, string> | undefined {
  if (!recorded) return undefined;
  const next = { ...recorded };
  const specById = new Map(spec.scenarios.map((s) => [s.id, s]));
  for (const id of judgedIds) {
    const s = specById.get(id);
    // Only refresh a key the run already carried: adding one for a scenario whose
    // rubric was never hashed would fabricate coverage.
    if (s && RUBRIC_PREFIX + id in next) next[RUBRIC_PREFIX + id] = rubricDigest(s, specDir, references?.[id]);
  }
  if (refreshPersona && PERSONA_KEY in next) next[PERSONA_KEY] = personaDigest(spec.judge_persona);
  return next;
}

export interface RegradeOptions {
  references?: JudgeReference[];
  runDir: string;
  spec: Spec;
  scenario: Scenario;
  adapter: HarnessAdapter;
  judge: ModelRef;
  specDir: string; // fixtures/neutral cwd base for the judge workspace
  threshold: number;
  /**
   * Which mode's saved transcripts to re-judge — the run's own mode, since
   * transcript filenames are `<id>.<mode>[.rep<k>].txt`.
   *
   * Defaults to `green` for callers that predate force being a scored mode. A
   * force-mode run whose transcripts were looked up as green found none and failed
   * with "nothing to re-grade", which is how ten scorable runs stayed ungraded.
   */
  mode?: string;
  /** Recorded repetition count; when supplied, missing/extra rep artifacts fail before judge calls. */
  expectedReps?: number;
  /** Select only repetitions with retained ERROR criterion votes. */
  onlyUnparsed?: boolean;
  prior?: ScenarioResult;
  subject?: ModelRef;
  piVersion?: string;
  now?: () => string;
}

function savedExecution(opts: Pick<RegradeOptions, "runDir" | "scenario" | "prior" | "subject" | "piVersion">, mode: string, rep: number | undefined, transcript: string): JudgeExecutionFacts {
  const repetition = rep ?? 0;
  const panel = opts.prior?.rep_judgments?.find(panel => panel.repetition === repetition);
  const hashes = [panel?.judgments[0]?.input?.trace_sha256, panel?.objective?.trace_sha256, opts.prior?.objective?.rep_trace_sha256?.[repetition],
    (opts.prior?.reps ?? 1) === 1 ? opts.prior?.objective?.trace_sha256 : undefined].filter((value): value is string => value !== undefined);
  if (new Set(hashes).size > 1) throw new Error(`${opts.scenario.id}#${repetition}: conflicting recorded trace digests; regrade refused.`);
  const execution = loadExecutionFacts(tracePath(opts.runDir, opts.scenario.id, mode, rep), {
    scenarioId: opts.scenario.id, mode, repetition, turns: opts.scenario.turns.length,
    subject: opts.subject, piVersion: opts.piVersion, responses: transcriptResponses(transcript, opts.scenario),
  }, hashes[0]);
  if (execution.status === "invalid") throw new Error(`${opts.scenario.id}#${repetition}: ${execution.reason} Regrade refused; retained results were not replaced.`);
  return execution;
}

/** Judge one saved transcript: writes the judge-raw artifact, emits a `judge-verdict` journal event (plus `misfire-flag` when the verdict is suspect), and returns the outcome. */
export async function judgeOneRep(opts: {
  runDir: string; spec: Spec; scenario: Scenario; transcript: string;
  adapter: HarnessAdapter; judge: ModelRef; specDir: string;
  mode: string; rep: number | undefined; now: () => string;
  /** True when this call revisits a saved subject transcript. */
  rejudge?: boolean;
  /** Retained objective evidence must precede missing-vote normalization. */
  objective?: RepOutcome["objective"];
  execution?: JudgeExecutionFacts;
  references?: JudgeReference[];
}): Promise<RepOutcome> {
  const { runDir, spec, scenario, transcript, adapter, judge, specDir, mode, rep, now } = opts;
  const startedAt = performance.now();
  const repField = rep === undefined ? {} : { rep };

  // A provider outage recorded in the transcript (either by `run()`'s marker or,
  // since the fix for I2, by `runStructured` too) must stay ERROR through a
  // re-judge. Without this check, `grade`/`regrade` reads the saved transcript
  // with no infrastructure-failure guard at all — the one `run.ts` applies BEFORE
  // ever calling this function — and re-judges "provider never ran the request"
  // into a model verdict, spending a judge call to turn infrastructure noise into
  // a false FAIL.
  const providerFailure = providerFailureFromTranscript(transcript);
  const executionFailure = executionFailureFromTranscript(transcript);
  if (providerFailure || executionFailure) {
    const reason = providerFailure ? `provider failure — ${providerFailure}` : `execution failure — ${executionFailure}`;
    appendJournal(runDir, { event: "judge-verdict", ts: now(), id: scenario.id, verdict: "ERROR", reason, suspect: false, ...repField });
    return {
      verdict: "ERROR", reason, suspect: false,
      metrics: { wall_time_ms: Math.max(0, Math.round(performance.now() - startedAt)), judge_calls: 0, judge_rejudge_calls: 0 },
    };
  }

  if (opts.execution?.status === "invalid") {
    const reason = `execution evidence: ${opts.execution.reason}`;
    appendJournal(runDir, { event: "judge-verdict", ts: now(), id: scenario.id, verdict: "ERROR", reason, suspect: false, ...repField });
    return { verdict: "ERROR", reason, suspect: false, objective: opts.objective,
      metrics: { wall_time_ms: Math.max(0, Math.round(performance.now() - startedAt)), judge_calls: 0, judge_rejudge_calls: 0 } };
  }
  const failed = scenario.mode === "seeded" ? failedCheck(transcript) : null;
  if (failed) {
    appendJournal(runDir, { event: "judge-verdict", ts: now(), id: scenario.id, ...failed, suspect: false, ...repField });
    return { ...failed, suspect: false, objective: opts.objective,
      metrics: { wall_time_ms: Math.max(0, Math.round(performance.now() - startedAt)), judge_calls: 0, judge_rejudge_calls: 0 } };
  }
  const prompt = prepareJudgePrompt({ skill: spec.skill, persona: spec.judge_persona, scenario, transcript, execution: opts.execution, references: opts.references }, specDir);
  const g = await judgeInWorkspace(adapter, judge, prompt, specDir, scenario.checklist.length);
  const inputBytes = JSON.stringify({ schema: 1, judge, execution: opts.execution ?? null, prompts: g.prompts }) + "\n";
  const inputHash = createHash("sha256").update(inputBytes).digest("hex");
  const artifact = `judge-input.${inputHash}.txt`;
  const inputPath = join(runDir, artifact);
  if (existsSync(inputPath)) {
    if (savedText(readFileSync(inputPath, "utf8")) !== inputBytes) throw new Error("judge input artifact has conflicting bytes");
  } else writeFileSync(inputPath, inputBytes, { encoding: "utf8", flag: "wx", mode: 0o600 });
  const notShown = notShownToJudge(opts.execution, transcript, basename(diffPath(runDir, scenario.id, mode, rep)));
  const input = { artifact, sha256: inputHash, execution: opts.execution?.status === "verified" ? "verified" as const : "unknown" as const,
    ...(opts.execution?.traceSha256 ? { trace_sha256: opts.execution.traceSha256 } : {}), ...(notShown.length ? { not_shown: notShown } : {}) };
  const rawPath = judgeRawPath(runDir, scenario.id, mode, rep);
  writeFileSync(rawPath, formatJudgeRawReplies(g.rawReplies), "utf8");
  if (g.verdict === "ERROR") g.reason = g.reason.replace("the saved judge reply", basename(rawPath));
  const outcome = normalizeRepOutcome({
    verdict: g.verdict, reason: g.reason, suspect: g.suspect, objective: opts.objective,
    judgment: { ordinal: 1, judge: { ...judge }, ...(g.calls?.length ? { calls: g.calls } : {}), verdict: g.verdict, reason: g.reason, suspect: g.suspect, criteria: completeCriterionVotes(g.criteria, scenario.checklist.length), judgeFormat: g.judgeFormat, input, ...(g.judgeRetries ? { judgeRetries: g.judgeRetries } : {}) },
    metrics: {
      wall_time_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      judge_calls: 1 + (g.judgeRetries ?? 0),
      judge_rejudge_calls: opts.rejudge ? 1 + (g.judgeRetries ?? 0) : 0,
    },
  });
  appendJournal(runDir, { event: "judge-verdict", ts: now(), id: scenario.id, verdict: outcome.verdict, reason: outcome.reason, suspect: outcome.suspect, ...repField });
  if (outcome.suspect) appendJournal(runDir, { event: "misfire-flag", ts: now(), id: scenario.id, reason: outcome.reason, ...repField });
  return outcome;
}

/**
 * Re-judge a scenario's saved transcript(s) for the run's mode with `judge` — no
 * harness re-run. Rewrites the judge-raw artifact per rep, emits per-rep
 * judge-verdict (+ misfire-flag) journal events, and returns the aggregated
 * ScenarioResult (override/note empty; the caller merges any prior override +
 * persists).
 */
export async function regradeScenario(opts: RegradeOptions): Promise<ScenarioResult> {
  const references = opts.references ?? resolveJudgeReferences(opts.scenario, opts.specDir);
  const now = opts.now ?? (() => new Date().toISOString());
  const mode = opts.mode ?? "green";
  let files = findTranscriptFiles(opts.runDir, opts.scenario.id, mode);
  if (opts.onlyUnparsed) files = files.filter(file => hasUnparsedVotes(opts.prior?.rep_judgments?.find(panel => panel.repetition === (repIndexOf(file) ?? 0))));
  if (files.length === 0) throw new Error(`no ${mode} transcripts for ${opts.scenario.id} in ${opts.runDir}`);
  const expected = opts.expectedReps ?? files.length;
  const expectedIndices = opts.onlyUnparsed
    ? opts.prior!.rep_judgments!.filter(hasUnparsedVotes).map(panel => expected === 1 ? null : panel.repetition).sort((a, b) => (a ?? -1) - (b ?? -1))
    : expected === 1 ? [null] : Array.from({ length: expected }, (_, index) => index);
  const actualIndices = files.map((file) => repIndexOf(file)).sort((a, b) => (a ?? -1) - (b ?? -1));
  if (files.length !== expectedIndices.length || JSON.stringify(actualIndices) !== JSON.stringify(expectedIndices)) {
    throw new Error(`${opts.scenario.id}: transcript artifacts are incomplete for ${expected} recorded rep(s) — re-run instead of grading a smaller repetition set`);
  }
  const repCount = expected;
  const outcomes: RepOutcome[] = [];
  for (let repetition = 0; repetition < expected; repetition++) {
    const panel = opts.prior?.rep_judgments?.find(panel => panel.repetition === repetition);
    if (opts.onlyUnparsed && !hasUnparsedVotes(panel)) {
      if (!panel) throw new Error(`missing retained judgments for ${opts.scenario.id}#${repetition}`);
      outcomes.push({ verdict: panel.recorded_verdict, reason: panel.judgments[0]?.reason ?? "", suspect: panel.judgments.length > 0 && !panel.judgments.some(judgment => !judgment.suspect && (judgment.verdict === "PASS" || judgment.verdict === "FAIL")), judgment: panel.judgments[0], objective: panel.objective });
      continue;
    }
    const file = files.find(file => (repIndexOf(file) ?? 0) === repetition)!;
    const rep = repIndexOf(file) ?? undefined;
    const transcript = savedText(readFileSync(join(opts.runDir, file), "utf8"));
    const execution = savedExecution(opts, mode, rep, transcript);
    outcomes.push(await judgeOneRep({
      runDir: opts.runDir, spec: opts.spec, scenario: opts.scenario, transcript,
      adapter: opts.adapter, judge: opts.judge, specDir: opts.specDir, mode, rep, now, rejudge: true,
      objective: panel?.objective ?? (expected === 1 ? opts.prior?.objective : undefined),
      execution, references,
    }));
  }
  const result = outcomesToResult(opts.scenario.id, outcomes, repCount, opts.threshold);
  if (opts.onlyUnparsed) result.rep_judgments = result.rep_judgments?.map(panel => {
    const prior = opts.prior!.rep_judgments!.find(prior => prior.repetition === panel.repetition)!;
    return hasUnparsedVotes(prior) ? panel : prior;
  });
  return result;
}

function hasUnparsedVotes(panel: RepJudgmentPanel | undefined): boolean {
  return panel?.judgments.some(judgment => judgment.criteria?.some(vote => vote.verdict === "ERROR")) ?? false;
}

export interface RegradeRunOptions {
  runDir: string;
  spec: Spec;
  adapter: HarnessAdapter;
  judge: ModelRef;
  specDir: string; // fixtures/neutral cwd base for the judge workspace
  now?: () => string;
  /**
   * Re-judge ONLY scenarios whose stored verdict is untrustworthy — suspect (misfire) or
   * JUDGE-AMBIGUOUS. Everything else is carried verbatim: their transcripts were judged
   * cleanly, so spending judge calls on them buys nothing.
   */
  onlySuspect?: boolean;
  /** Rejudge only these recorded scenarios; untouched verdicts remain historical. */
  only?: string[];
  /** Rejudge only retained repetitions containing ERROR criterion votes, with the recorded judge. */
  onlyUnparsed?: boolean;
}

/**
 * Re-judge every scenario in a run dir that has a transcript for the run's own
 * mode, with `judge` — no harness re-run. Targets are the run's RECORDED scenarios
 * (falling back to the spec for a run with no prior results.yaml), so re-grading
 * rewrites the whole results.yaml consistently with what the run actually recorded.
 * Each target must still exist in the spec (for its checklist) AND have a
 * transcript on disk for that mode; anything missing fails fast before spending
 * any judge calls. Preserves each prior scenario's override/note, rewrites
 * results.yaml, emits the `score` journal event, and returns the new
 * ResultsFile. Shared by `cmdGrade` and the pi-extension's `judge` command.
 */
export async function regradeRun(opts: RegradeRunOptions): Promise<ResultsFile> {
  throwIfProcessAborted();
  const { runDir, spec, adapter, specDir } = opts;
  const now = opts.now ?? (() => new Date().toISOString());

  const prev = existsSync(join(runDir, "results.yaml")) ? readResults(runDir) : null;
  if (opts.onlyUnparsed && !prev) throw new Error(`--unparsed-only needs a prior results.yaml in ${runDir}`);
  if (opts.onlyUnparsed && opts.onlySuspect) throw new Error("--unparsed-only cannot be combined with --suspect-only");
  const judge = opts.onlyUnparsed ? prev!.judge : opts.judge;
  // Carried across a re-judge, per field, because the right answer differs:
  //  - `override`/`note`  — the author's, never the judge's to discard.
  //  - `objective`        — a re-judge does NOT re-evaluate trace gates (that is
  //    `regate`), so the recorded evidence still describes this run. Dropping it
  //    silently downgraded a gated scenario to "no assertions declared".
  // `adjudication` is dropped when its repetition is rejudged. A selective
  // repair of a different repetition carries that untouched evidence instead.
  // The whole prior result per id — `rebuildScenarioResult` decides, field by
  // field, what survives. Passing a hand-picked subset here is how fields got
  // dropped before.
  const overrides = new Map((prev?.scenarios ?? []).map((s) => [s.id, s]));
  const mode = prev?.mode ?? "green";

  // Re-grading rewrites the WHOLE results.yaml, so re-judge exactly the
  // scenarios the run recorded (falling back to the spec for a run with no
  // prior results). The guard and the loop iterate the SAME `targets` set, so
  // they can't diverge: each target must still exist in the spec (for its
  // checklist) AND have a transcript on disk — only overridden transcripts
  // survive a commit (audit-trail design). Anything missing would silently drop
  // a recorded verdict or shrink the grade denominator. Fail fast, before
  // spending any judge calls.
  const specById = new Map(spec.scenarios.map((s) => [s.id, s]));
  const recorded = prev?.scenarios ?? spec.scenarios.map((s) => ({ id: s.id } as ScenarioResult));
  let targets = recorded.map((s) => s.id);
  if (opts.only !== undefined) {
    if (!opts.only.length || opts.only.some(id => !id.trim()) || new Set(opts.only).size !== opts.only.length) throw new Error("Selected scenarios must be a nonempty unique ID list");
    const unknown = opts.only.filter(id => !targets.includes(id));
    if (unknown.length) throw new Error(`Unknown recorded scenario(s): ${unknown.join(", ")}`);
    targets = targets.filter(id => opts.only!.includes(id));
  }
  if (opts.onlySuspect) {
    if (!prev) throw new Error(`--suspect-only needs a prior results.yaml in ${runDir}`);
    targets = prev.scenarios.filter(s => targets.includes(s.id))
      .filter((s) => s.suspect || s.judge_verdict === "JUDGE-AMBIGUOUS")
      .map((s) => s.id);
  }
  if (opts.onlyUnparsed) targets = recorded.filter(s => targets.includes(s.id) && s.rep_judgments?.some(hasUnparsedVotes)).map(s => s.id);
  // Schema-3 delivery is a prerequisite for behavioral judging. A later `grade`
  // cannot turn an undelivered or unauthenticated transcript into product evidence.
  if (prev?.schema === 3) {
    const blocked = new Set(prev.scenarios.filter(s => s.objective?.assertions.some(a => a.kind === "skill_delivered" && a.status !== "PASS")).map(s => s.id));
    targets = targets.filter(id => !blocked.has(id));
  }
  if (targets.length === 0 && prev) {
    // Nothing judgeable — a no-op, preserving both evidence and judge identity.
    return prev;
  }
  if (prev && targets.length !== recorded.length && !sameModelProfile(judge, prev.judge)) throw new Error("Selective regrade must use the recorded judge; regrade the whole run to change judge");

  const completeTranscripts = (record: ScenarioResult): boolean => {
    const expected = record.reps ?? 1;
    const files = findTranscriptFiles(runDir, record.id, mode);
    if (opts.onlyUnparsed) {
      return record.rep_judgments?.length === expected && record.rep_judgments.every(panel =>
        !hasUnparsedVotes(panel) || files.some(file => (repIndexOf(file) ?? 0) === panel.repetition),
      ) || false;
    }
    const expectedIndices = expected === 1 ? [null] : Array.from({ length: expected }, (_, index) => index);
    const actualIndices = files.map((file) => repIndexOf(file)).sort((a, b) => (a ?? -1) - (b ?? -1));
    return files.length === expected && JSON.stringify(actualIndices) === JSON.stringify(expectedIndices);
  };
  const recordedById = new Map(recorded.map((record) => [record.id, record]));
  const missing = targets.filter((id) => !specById.has(id) || !completeTranscripts(recordedById.get(id)!));
  if (missing.length === targets.length) {
    throw new Error(`no ${mode} transcripts in ${runDir} — nothing to re-grade`);
  }
  if (missing.length > 0) {
    throw new Error(
      `cannot re-grade ${missing.join(", ")} in ${runDir} (transcript missing or scenario no longer in the spec) — re-run instead of grading`
    );
  }

  if (opts.onlyUnparsed) {
    const drifted = targets.filter(id => {
      const count = recordedById.get(id)!.criterion_count;
      return count !== undefined && count !== specById.get(id)!.checklist.length;
    });
    if (drifted.length) throw new Error(`criterion count changed for ${drifted.join(", ")} — use full grade instead of --unparsed-only`);
  }

  // Refuse the whole selected batch before spending on any earlier cell. Recheck
  // again immediately before each call so a later filesystem edit is not trusted.
  for (const id of targets) {
    const prior = recordedById.get(id)!;
    for (const file of findTranscriptFiles(runDir, id, mode)) {
      const rep = repIndexOf(file) ?? undefined;
      if (opts.onlyUnparsed && !hasUnparsedVotes(prior.rep_judgments?.find(panel => panel.repetition === (rep ?? 0)))) continue;
      savedExecution({ runDir, scenario: specById.get(id)!, prior,
        ...(prev?.model.includes(":") ? { subject: prev.subject_profile ?? parseModelRef(prev.model) } : {}), piVersion: prev?.harness_cli_version,
      }, mode, rep, savedText(readFileSync(join(runDir, file), "utf8")));
    }
  }

  const references = Object.fromEntries(targets.map(id => [id, resolveJudgeReferences(specById.get(id)!, specDir)]));
  return withResourceMonitoring(runDir, async () => {
  const targetSet = new Set(targets);
  const scenarioResults: ScenarioResult[] = [];
  for (const rec of recorded) {
    throwIfProcessAborted();
    const id = rec.id;
    if (!targetSet.has(id)) {
      scenarioResults.push(rec); // clean verdict, carried verbatim (onlySuspect)
      continue;
    }
    const scenario = specById.get(id)!; // guaranteed present by the guard above
    const prevScenario = prev?.scenarios.find((s) => s.id === id);
    const threshold = effectiveThreshold(prevScenario, scenario);
    const rr = await regradeScenario({
      runDir, spec, scenario, adapter, judge, specDir, threshold, mode, now,
      references: references[id],
      expectedReps: prevScenario?.reps ?? 1, onlyUnparsed: opts.onlyUnparsed, prior: prevScenario,
      ...(prev?.model.includes(":") ? { subject: prev.subject_profile ?? parseModelRef(prev.model) } : {}), piVersion: prev?.harness_cli_version,
    });
    const carry = overrides.get(id);
    if (prev?.schema === 3) rr.criterion_count = scenario.checklist.length;
    rr.metrics = mergeScenarioMetrics(carry?.metrics, rr.metrics);
    rr.rep_judgments = carryRepObjectives(rr.rep_judgments, carry?.rep_judgments);
    // Gates still describe the original subject execution. An adjudication of
    // an untouched repetition also survives, bounded by rebuild's conflict guards.
    const carryAdjudication = opts.onlyUnparsed && carry?.adjudication && !hasUnparsedVotes(
      carry.rep_judgments?.find(panel => panel.repetition === (carry.adjudication!.repetition ?? 0)),
    );
    scenarioResults.push(rebuildScenarioResult(rr, carry, { objective: "carry", adjudication: carryAdjudication ? "carry" : "drop" }));
  }

  const ctx = scoreContextFor({ mode, partial: prev?.partial }, spec);
  const results = writeResults(runDir, {
    schema: prev?.schema,
    subject_invocations: prev?.subject_invocations,
    skill: spec.skill,
    harness: prev?.harness ?? "pi",
    // The harness CLI that produced these transcripts, carried verbatim: a re-grade
    // re-asks the judge, it does not re-deliver the skill, so stamping today's pi
    // here would credit the old transcripts to a version that never ran them.
    harness_cli_version: prev?.harness_cli_version,
    harness_cli_qualification: prev?.harness_cli_qualification,
    delivery_canary: prev?.delivery_canary,
    delivery_observations: prev?.delivery_observations,
    // The arm is provenance of the MEASUREMENT, not of this rewrite, and it is the
    // only record that a `+<arm>` run actually delegated: rebuilding the draft
    // field-by-field without it silently deleted `definitions`/`ledger_events`
    // from any arm run that was ever re-graded, leaving a record
    // indistinguishable from a vacuous arm. Same reason `harness_cli_version`,
    // `delivery_canary` and `source_hashes` are carried here.
    arm: prev?.arm,
    model: prev?.model ?? "unknown",
    subject_profile: prev?.subject_profile,
    judge: { ...judge },
    timestamp: prev?.timestamp ?? now(),
    label: prev?.label ?? null,
    mode,
    // A re-grade judges the SAVED transcripts, which were produced by the OLD text —
    // the recorded **stimulus** hashes stay, keeping an honestly-stale run honestly
    // stale. The rubric hashes are a different matter: this re-grade applied the
    // CURRENT checklist and persona to those transcripts, so "the verdicts reflect
    // today's rubric" is now a true statement about the record, and the hashes should
    // say so. Doctrine narrowed 0.4.0, from "recorded hashes stay" to "recorded
    // *stimulus* hashes stay" — see refreshRubricHashes.
    partial: prev?.partial,
    source_hashes: opts.onlyUnparsed ? prev?.source_hashes : refreshRubricHashes(prev?.source_hashes, spec, targets, opts.specDir, references, targets.length === recorded.length),
    source_hash_roots: prev?.source_hash_roots,
    scenarios: scenarioResults,
  }, ctx);
  const g = results.effective_grade;
  if (ctx) {
    appendJournal(runDir, {
      event: "score", ts: now(),
      passed: g.passed, total: g.total, pct: g.pct, letter: g.letter, ship: g.ship, note: g.note,
    });
  }
  return results;
  });
}
