import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Spec, Scenario } from "./spec.js";
import type { HarnessAdapter, ModelRef } from "./adapters/types.js";
import { parseModelRef, sameModelProfile } from "./adapters/types.js";
import { parseVerdict, detectMisfire, resolveJudgeReferences, savedText } from "./grade.js";
import { evaluateNeedleGates, evaluateOutputGates, hasNeedleGates, hasOutputGates } from "./seeded.js";
import { evaluateTraceGates } from "./trace-gates.js";
import { mergeTraces, deserializeTrace } from "./execution-trace.js";
import { judgeOneRep } from "./regrade.js";
import { loadExecutionFacts, transcriptResponses, unavailableExecution } from "./judge-evidence.js";
import {
  readResults, writeResults, diffPath, transcriptPath, judgeRawPath,
  findDiffFiles, findTranscriptFiles, findTraceFiles, tracePath,
  type ObjectiveResult, effectiveThreshold, scoreContextFor,
  rebuildScenarioResult, mergeScenarioMetrics, deliveryStatusForObservations,
  type ResultsFile, type ScenarioResult, type Judgment,
} from "./results.js";
import { outcomesToResult, type RepOutcome } from "./reps.js";
import { appendJournal } from "./journal.js";
import { gatesDigest, GATES_PREFIX } from "./sources.js";
import type { Verdict } from "./score.js";

export interface RegateOptions {
  runDir: string;
  spec: Spec;
  specDir: string;
  adapter: HarnessAdapter;
  judge: ModelRef;
  now?: () => string;
}

export interface RegateChange {
  id: string;
  from: Verdict;
  to: Verdict;
  /** What the corrected needles say about this scenario now. */
  gate: "pass" | "fail" | "error";
  /** Whether re-deciding it required a judge call (only a gate-FAIL → gate-pass flip does). */
  judged: boolean;
}

export interface RegateResult {
  results: ResultsFile;
  changes: RegateChange[];
  /** Judge calls actually made, for the cost line the CLI prints. */
  judgeCalls: number;
}

/** Marker in a saved transcript that a needle gate reported a failure. */
const GATE_FAILED_RE = /: (MISSING|PRESENT)$/m;

const TRAILER = "=== SEEDED GATES ===";
const DIFF_HEADER = "=== STAGED DIFF ===";
const TRAILER_LINE_RE = /^=== SEEDED GATES ===[ \t]*$/gm;
const DIFF_HEADER_LINE_RE = /^=== STAGED DIFF ===[ \t]*$/gm;

/** Last exact full-line marker before `before`; model/diff substrings do not count. */
function lastLineIndexBefore(text: string, pattern: RegExp, before = text.length): number {
  pattern.lastIndex = 0;
  let found = -1;
  for (const match of text.matchAll(pattern)) {
    if (match.index >= before) break;
    found = match.index;
  }
  return found;
}

/**
 * Rebuild a transcript with a fresh gates trailer, preserving the model's turns and
 * the embedded diff exactly.
 *
 * The trailer is harness-generated annotation appended *after* the model's output, so
 * regenerating it corrects our own note rather than falsifying a transcript. The old
 * file is still kept beside the new one (`.pre-regate.txt`) so the audit trail never
 * depends on the reader accepting that distinction.
 */
function rewriteTranscript(path: string, gateLines: string[]): void {
  const original = savedText(readFileSync(path, "utf8"));
  // The harness-owned diff header is last; the harness-owned trailer is the last
  // exact trailer line before it. Prefixes and marker text inside the diff do not
  // become structural boundaries.
  const diffAt = lastLineIndexBefore(original, DIFF_HEADER_LINE_RE);
  const trailerAt = lastLineIndexBefore(original, TRAILER_LINE_RE, diffAt === -1 ? original.length : diffAt);
  if (trailerAt === -1) return; // no trailer to correct (non-seeded shape); leave it alone
  const head = original.slice(0, trailerAt);
  const tail = diffAt === -1 ? "" : original.slice(diffAt);
  renameSync(path, path.replace(/\.txt$/, ".pre-regate.txt"));
  writeFileSync(path, `${head}${TRAILER}\n${gateLines.join("\n")}\n\n${tail}`, "utf8");
}

/** Recover a rep's judge verdict from retained structured evidence or its legacy prose artifact. */
function verdictFromSavedJudgement(
  runDir: string,
  id: string,
  mode: string,
  rep: number | undefined,
  retained: Judgment | undefined,
): RepOutcome | null {
  const path = judgeRawPath(runDir, id, mode, rep);
  if (!existsSync(path)) return null;
  if (retained?.judgeFormat === "json") {
    return {
      verdict: retained.verdict,
      reason: retained.reason,
      suspect: retained.suspect,
      judgment: retained,
    };
  }
  const raw = readFileSync(path, "utf8");
  const parsed = parseVerdict(raw);
  return { verdict: parsed.verdict, reason: parsed.reason, suspect: detectMisfire(raw, parsed.verdict) };
}

/**
 * Re-evaluate diff, output, and trace gates against a run's saved artifacts and
 * re-decide the verdicts they determined — without re-running the model.
 *
 * `diff_contains` / `diff_excludes` are pure functions of the diff, and
 * `output_matches` / `output_excludes` are pure functions of the saved final
 * assistant message. Since
 * `f6a5f6c` every seeded rep persists its diff as a run artifact. So the defect class
 * "the gate was wrong, the behavior wasn't" — hit three times in the reference corpus
 * (a context needle, a baseline-satisfied needle, a filename needle) — no longer costs
 * a re-run. Measured on the C2 needle fix: **9 judge calls instead of 81
 * rep-executions across three models.**
 *
 * Per rep, exactly one of four things happens:
 *
 * | old gate | new gate | outcome | cost |
 * |---|---|---|---|
 * | fail | fail | FAIL, with the corrected reason | free |
 * | pass | fail | FAIL — the gate is objective and it says no | free |
 * | pass | pass | the rep's saved judgement, re-parsed from its judge-raw artifact | free |
 * | fail | pass | judged now: the judge never saw this rep, because the gate blocked it | 1 judge call |
 *
 * That third row is what keeps this cheap without guessing: a rep the judge already
 * saw has its verdict on disk, so regate re-reads it rather than re-asking.
 *
 * Output gates likewise use the complete saved transcript set and never re-run the
 * subject. A newly failing output gate is therefore judge-free.
 *
 * **Limits, deliberately hard failures rather than partial work:** `assert.vitest` and
 * `assert.post_test` need the workspace and cannot be re-evaluated from any artifact,
 * so a scenario carrying either is not regatable. Diffs and judge-raw files are
 * gitignored, so this works for whoever holds the run dirs — the repo owner, or CI that
 * just ran — which is exactly the situation it is needed in.
 */
export async function regateRun(opts: RegateOptions): Promise<RegateResult> {
  const now = opts.now ?? (() => new Date().toISOString());
  const prev = readResults(opts.runDir);
  if (!sameModelProfile(prev.judge, opts.judge)) {
    throw new Error("Regate requires the recorded judge model/thinking profile. Regate with that profile, then perform a complete saved-answer regrade to change the judge.");
  }
  // The run's own mode names its artifacts (`<id>.<mode>[.rep<k>].diff.txt`). Read
  // from the record rather than assumed green: force runs are scored measurements
  // too, and looking for green artifacts under a force run finds nothing at all.
  const mode = prev.mode;
  const specById = new Map(opts.spec.scenarios.map((s) => [s.id, s]));

  // Why a scenario cannot be regated, collected rather than thrown one at a time: a
  // mixed spec (needles here, vitest there) should regate what it can, and only a run
  // with nothing regatable is an error worth refusing.
  const blocked: string[] = [];
  const targets: Scenario[] = [];
  for (const rec of prev.scenarios) {
    const s = specById.get(rec.id);
    const needles = hasNeedleGates(s ?? ({} as Scenario));
    const outputGated = hasOutputGates(s ?? ({} as Scenario));
    const traceGated = Boolean(s?.traceAssert);
    if (!s || (!needles && !outputGated && !traceGated)) continue; // nothing for regate to re-decide
    if (s.assert?.vitest || s.assert?.post_test) {
      blocked.push(
        `${s.id}: declares ${s.assert.vitest ? "assert.vitest" : "assert.post_test"}, which needs the workspace — ` +
          `no saved artifact can stand in for it, so this scenario needs a re-run`,
      );
      continue;
    }
    const expectedReps = rec.reps ?? 1;
    const expectedSuffixes = expectedReps === 1 ? [undefined] : Array.from({ length: expectedReps }, (_, index) => index);
    const complete = (paths: string[], expectedPaths: string[]) =>
      paths.length === expectedPaths.length && expectedPaths.every((path) => paths.includes(basename(path)));
    if (needles && !complete(findDiffFiles(opts.runDir, s.id, mode), expectedSuffixes.map((rep) => diffPath(opts.runDir, s.id, mode, rep)))) {
      blocked.push(`${s.id}: staged-diff artifacts are incomplete for ${expectedReps} recorded rep(s) — regate refuses a partial repetition set`);
      continue;
    }
    if (outputGated && !complete(findTranscriptFiles(opts.runDir, s.id, mode), expectedSuffixes.map((rep) => transcriptPath(opts.runDir, s.id, mode, rep)))) {
      blocked.push(`${s.id}: transcript artifacts are incomplete for ${expectedReps} recorded rep(s) — regate refuses a partial repetition set`);
      continue;
    }
    // A trace gate is only re-decidable from a saved trace. A run recorded before
    // traces existed has none, and saying so is the whole point — pretending
    // regate can answer would report a verdict derived from no evidence.
    if (traceGated && !complete(findTraceFiles(opts.runDir, s.id, mode), expectedSuffixes.map((rep) => tracePath(opts.runDir, s.id, mode, rep)))) {
      blocked.push(
        `${s.id}: assert.trace artifacts are incomplete for ${expectedReps} recorded rep(s) ` +
          `(traces are gitignored, or capture failed) — it needs a re-run`,
      );
      continue;
    }
    targets.push(s);
  }

  if (targets.length === 0) {
    throw new Error(
      `nothing to regate in ${opts.runDir}` +
        (blocked.length > 0 ? `:\n  ${blocked.join("\n  ")}` : " — no scenario declares diff/output assertions or assert.trace"),
    );
  }

  const references = Object.fromEntries(targets.map(s => [s.id, resolveJudgeReferences(s, opts.specDir)]));
  const changes: RegateChange[] = [];
  let judgeCalls = 0;
  const scenarios: ScenarioResult[] = [];

  for (const rec of prev.scenarios) {
    const scenario = targets.find((s) => s.id === rec.id);
    if (!scenario) {
      scenarios.push(rec); // untouched: not regatable, or no gates
      continue;
    }

    const expectedReps = rec.reps ?? 1;
    const repKeys = (expectedReps === 1 ? [undefined] : Array.from({ length: expectedReps }, (_, index) => index)).map((rep) => ({
      rep,
      diffFile: hasNeedleGates(scenario) ? basename(diffPath(opts.runDir, scenario.id, mode, rep)) : undefined,
    }));
    const outcomes: RepOutcome[] = [];
    // Per scenario, not run-wide: with several regated scenarios, a global counter
    // would report every change as "re-judged" because some other scenario was.
    let judgedHere = 0;
    let gateFailedHere = false;
    let gateErroredHere = false;
    for (const { rep, diffFile } of repKeys) {
      const diff = diffFile ? savedText(readFileSync(join(opts.runDir, diffFile), "utf8")) : "";
      const needleGate = diffFile ? evaluateNeedleGates(scenario, diff) : { lines: [] as string[], failure: null as string | null };
      const tPath = transcriptPath(opts.runDir, scenario.id, mode, rep);
      const before = existsSync(tPath) ? savedText(readFileSync(tPath, "utf8")) : "";
      const outputGate = evaluateOutputGates(scenario, before);
      const retainedPanel = rec.rep_judgments?.find(panel => panel.repetition === (rep ?? 0));
      const recordedTraceHashes = [retainedPanel?.judgments[0]?.input?.trace_sha256, retainedPanel?.objective?.trace_sha256,
        rec.objective?.rep_trace_sha256?.[rep ?? 0], rec.reps === undefined ? rec.objective?.trace_sha256 : undefined].filter((hash): hash is string => hash !== undefined);
      const execution = new Set(recordedTraceHashes).size > 1
        ? unavailableExecution("Conflicting recorded trace digests.", "invalid")
        : loadExecutionFacts(tracePath(opts.runDir, scenario.id, mode, rep), {
        scenarioId: scenario.id, mode, repetition: rep ?? 0, turns: scenario.turns.length,
        ...(prev.model.includes(":") ? { subject: prev.subject_profile ?? parseModelRef(prev.model) } : {}), piVersion: prev.harness_cli_version,
        responses: transcriptResponses(before, scenario),
      }, recordedTraceHashes[0]);

      // Output and trace gates are re-decided from saved artifacts. Free: no model, no judge.
      let traceFailure: string | null = null;
      const expectedOutputHash = rec.objective?.rep_output_sha256?.[rep ?? 0]
        ?? (rec.reps === undefined ? rec.objective?.output_sha256 : undefined);
      const outputDigestMismatch = expectedOutputHash !== undefined && expectedOutputHash !== outputGate.outputSha256;
      const outputIntegrityAssertion = outputDigestMismatch
        ? [{ kind: "output_evidence", status: "ERROR" as const, detail: "saved final assistant message no longer matches the hash recorded by the run" }]
        : [];
      let objective: ObjectiveResult | undefined = hasOutputGates(scenario)
        ? {
            status: outputDigestMismatch ? "ERROR" : outputGate.status,
            ...(outputGate.outputSha256 ? { output_sha256: outputGate.outputSha256 } : {}),
            assertions: [...outputIntegrityAssertion, ...outputGate.assertions],
          }
        : undefined;
      if (execution.status === "invalid") {
        traceFailure = `objective: ${execution.reason}`;
        objective = { ...(objective ?? {}), status: "ERROR", assertions: [...(objective?.assertions ?? []), { kind: "trace_evidence", status: "ERROR", detail: execution.reason }] };
      } else if (scenario.traceAssert) {
        const tp = tracePath(opts.runDir, scenario.id, mode, rep);
        // A PARTIAL read is refused, not graded. `deserializeTrace` returns null
        // for a malformed line and for a version it declines, and dropping those
        // silently graded whatever survived: a 3-turn trace with a torn middle
        // line reported `forbid_calls: [bash] → PASS` when the lost turn was the
        // one that called bash. The write side already refuses an incomplete
        // stream (`pi.ts` throws on no terminal event) precisely so "called
        // nothing" and "recorded nothing" cannot look the same; the read side
        // has to hold the same line.
        const lines = existsSync(tp)
          ? readFileSync(tp, "utf8").split("\n").filter((l) => l.trim())
          : [];
        const parsed = lines.map((l) => deserializeTrace(l));
        const usable = parsed.filter((t): t is NonNullable<typeof t> => t !== null);
        const merged = usable.length === lines.length ? mergeTraces(usable) : null;
        if (merged === null) {
          traceFailure =
            usable.length === lines.length
              ? "objective: saved trace is missing or unreadable — cannot re-evaluate assert.trace"
              : `objective: saved trace is incomplete (${usable.length}/${lines.length} turns readable) — cannot re-evaluate assert.trace`;
          objective = { ...(objective ?? {}), status: "ERROR", assertions: objective?.assertions ?? [] };
        } else {
          const g = evaluateTraceGates(scenario.traceAssert, merged);
          const expectedHash = rec.objective?.rep_trace_sha256?.[rep ?? 0] ?? (rec.reps === undefined ? rec.objective?.trace_sha256 : undefined);
          const digestMismatch = expectedHash !== undefined && expectedHash !== merged.trace_sha256;
          const integrityAssertion = digestMismatch
            ? [{ kind: "trace_evidence", status: "ERROR" as const, detail: "saved trace no longer matches the hash recorded by the run" }]
            : [];
          const priorStatus = objective?.status ?? "PASS";
          const status = digestMismatch || g.status === "ERROR" || priorStatus === "ERROR"
            ? "ERROR"
            : g.status === "FAIL" || priorStatus === "FAIL"
              ? "FAIL"
              : "PASS";
          objective = {
            ...(objective ?? { assertions: [] }), status,
            trace_version: merged.trace_version, trace_sha256: merged.trace_sha256,
            assertions: [...(objective?.assertions ?? []), ...integrityAssertion, ...g.assertions],
          };
          if (g.status === "FAIL" || g.status === "ERROR" || digestMismatch) {
            const bad = [...integrityAssertion.map((x) => x.detail), ...g.assertions.filter((x) => x.status === g.status && g.status !== "PASS").map((x) => x.detail)];
            traceFailure = `objective: ${bad.join("; ")}`;
          }
        }
      }

      // Prompt delivery was observed during the subject invocation and cannot be
      // replayed by regate. Carry its objective finding while refreshing only
      // trace/needle assertions.
      const retainedDelivery = rec.objective?.assertions.find(assertion => assertion.kind === "skill_delivered");
      const repObservations = prev.subject_invocations?.filter(observation => observation.scenario_id === scenario.id && observation.repetition === (rep ?? 0)) ?? [];
      const delivery = prev.schema === 3
        ? { kind: "skill_delivered", status: deliveryStatusForObservations(repObservations), detail: `${repObservations.length} retained provider request observation(s)` }
        : retainedDelivery;
      if (delivery) {
        const prior = objective?.status ?? "PASS";
        const status = delivery.status === "ERROR" || prior === "ERROR" ? "ERROR" : delivery.status === "NOT-MEASURED" ? "NOT-MEASURED" : prior === "FAIL" ? "FAIL" : "PASS";
        objective = { ...(objective ?? {}), status, assertions: [delivery, ...(objective?.assertions ?? [])] };
        if (delivery.status !== "PASS") traceFailure = `objective: ${delivery.detail}`;
      }

      const outputFailure = outputDigestMismatch
        ? "objective: saved final assistant message no longer matches the hash recorded by the run"
        : outputGate.status === "ERROR" || outputGate.status === "FAIL" ? outputGate.failure : null;
      const gate = { lines: [...needleGate.lines, ...outputGate.lines], failure: needleGate.failure ?? outputFailure ?? traceFailure };

      // Two sources, because the two gate kinds record their prior state
      // differently: a seeded needle gate leaves a trailer in the transcript, a
      // trace gate leaves an `objective` block on the result. Reading only the
      // trailer meant a trace gate flipping to PASS never triggered the re-judge
      // it needs, leaving a stale FAIL verdict beside a PASS objective.
      const perRepObjective = rec.rep_judgments?.find(panel => panel.repetition === (rep ?? 0))?.objective;
      // Modern --reps records carry objective evidence per repetition. Falling
      // back to the strict scenario aggregate there would label every rep failed
      // when only one failed, and unnecessarily re-judge already-passing reps.
      // Legacy records without panels have only the aggregate, so retain that
      // conservative fallback for compatibility.
      const oldObjective = perRepObjective ?? (rec.rep_judgments?.length ? undefined : rec.objective);
      const oldObjectiveFailed = oldObjective?.status === "FAIL" || oldObjective?.status === "ERROR" || oldObjective?.status === "NOT-MEASURED";
      const oldDiffAt = lastLineIndexBefore(before, DIFF_HEADER_LINE_RE);
      const oldTrailerAt = lastLineIndexBefore(before, TRAILER_LINE_RE, oldDiffAt === -1 ? before.length : oldDiffAt);
      const oldGateTrailer = oldTrailerAt === -1
        ? ""
        : before.slice(oldTrailerAt, oldDiffAt === -1 ? before.length : oldDiffAt);
      const oldGateFailed = GATE_FAILED_RE.test(oldGateTrailer) || oldObjectiveFailed;

      // The trailer is regenerated whatever the outcome: leaving a stale
      // `MISSING` note beside a corrected verdict would misinform the next reader
      // (and the next judge, which reads this transcript).
      if (existsSync(tPath)) rewriteTranscript(tPath, gate.lines);

      if (gate.failure) {
        if (objective?.status === "ERROR" || objective?.status === "NOT-MEASURED") gateErroredHere = true;
        else gateFailedHere = true;
        outcomes.push({ verdict: objective?.status === "ERROR" ? "ERROR" : objective?.status === "NOT-MEASURED" ? "NOT-MEASURED" : "FAIL", reason: gate.failure, suspect: false, objective });
        continue;
      }
      if (!oldGateFailed) {
        // The judge already saw this rep. Its verdict is on disk — re-read it rather
        // than paying to ask the same question again.
        const panel = rec.rep_judgments?.find(candidate => candidate.repetition === (rep ?? 0));
        const retained = panel?.judgments.find(judgment => judgment.ordinal === 1) ?? panel?.judgments[0];
        const saved = verdictFromSavedJudgement(opts.runDir, scenario.id, mode, rep, retained);
        outcomes.push({ ...(saved ?? { verdict: rec.judge_verdict, reason: rec.judge_reason, suspect: rec.suspect }), objective });
        continue;
      }
      // The gate blocked this rep before, so no judgement of it exists anywhere.
      const transcript = readFileSync(tPath, "utf8");
      const judged = await judgeOneRep({
        runDir: opts.runDir, spec: opts.spec, scenario, transcript,
        adapter: opts.adapter, judge: opts.judge, specDir: opts.specDir,
        mode, rep, now, rejudge: true, execution, objective, references: references[scenario.id],
      });
      outcomes.push({ ...judged, objective });
      judgeCalls += judged.metrics?.judge_calls ?? 0;
      judgedHere++;
    }

    const threshold = effectiveThreshold(rec, scenario);
    const next = outcomesToResult(scenario.id, outcomes, outcomes.length, threshold);
    if (prev.schema === 3) {
      next.criterion_count = scenario.checklist.length;
      next.rep_judgments = outcomes.map((outcome, repetition) => {
        const fresh = next.rep_judgments?.find(panel => panel.repetition === repetition);
        const prior = rec.rep_judgments?.find(panel => panel.repetition === repetition);
        const judgments = fresh?.judgments.length ? fresh.judgments : prior?.judgments ?? [];
        return {
          repetition,
          judgments,
          recorded_verdict: outcome.verdict,
          ...(outcome.objective ? { objective: outcome.objective } : {}),
        };
      });
    }
    next.metrics = mergeScenarioMetrics(rec.metrics, next.metrics);
    // Overrides and their notes survive: a regate re-decides the gate, and an author
    // override is a statement about the judge, not about the needle.
    // `regate` re-evaluates gates from saved artifacts. It may judge a previously
    // blocked fail→pass rep above; carrying the recorded panel still preserves any
    // earlier multi-judge decision for judgments that were not replaced.
    scenarios.push(rebuildScenarioResult(next, rec, { objective: "fresh", adjudication: "carry" }));

    const to = next.judge_verdict;
    if (to !== rec.judge_verdict) {
      changes.push({
        id: scenario.id, from: rec.judge_verdict, to,
        gate: gateErroredHere ? "error" : gateFailedHere ? "fail" : "pass",
        judged: judgedHere > 0,
      });
    }
  }

  const ctx = scoreContextFor(prev, opts.spec);

  const results = writeResults(opts.runDir, {
    schema: prev.schema, subject_invocations: prev.subject_invocations,
    skill: prev.skill, harness: prev.harness, model: prev.model, subject_profile: prev.subject_profile,
    // Carried verbatim: a regate re-reads saved diffs, it never re-runs the harness.
    harness_cli_version: prev.harness_cli_version, harness_cli_qualification: prev.harness_cli_qualification,
    delivery_canary: prev.delivery_canary,
    delivery_observations: prev.delivery_observations,
    // The arm is provenance of the MEASUREMENT, not of this rewrite, and it is the
    // only record that a `+<arm>` run actually delegated: rebuilding the draft
    // field-by-field without it silently deleted `definitions`/`ledger_events`
    // from any arm run that was ever re-graded, leaving a record
    // indistinguishable from a vacuous arm. Same reason `harness_cli_version`,
    // `delivery_canary` and `source_hashes` are carried here.
    arm: prev.arm,
    judge: { ...opts.judge },
    timestamp: prev.timestamp, label: prev.label, mode: prev.mode, partial: prev.partial,
    // Only the `gates:` keys of the scenarios actually re-evaluated. Stimulus, rubric
    // and policy were not re-decided here, so their hashes stay exactly as recorded.
    source_hashes: refreshGateHashes(prev.source_hashes, targets),
    source_hash_roots: prev.source_hash_roots,
    scenarios,
  }, ctx);

  appendJournal(opts.runDir, {
    event: "regate", ts: now(),
    scenarios: targets.map((s) => s.id),
    changed: changes.map((c) => `${c.id}: ${c.from}->${c.to} (gate ${c.gate}${c.judged ? ", re-judged" : ""})`),
    judge_calls: judgeCalls,
    ...(blocked.length > 0 ? { skipped: blocked } : {}),
  });

  return { results, changes, judgeCalls };
}

function refreshGateHashes(
  recorded: Record<string, string> | undefined,
  regated: Scenario[],
): Record<string, string> | undefined {
  if (!recorded) return undefined;
  const next = { ...recorded };
  for (const s of regated) {
    const digest = gatesDigest(s);
    if (digest !== null && GATES_PREFIX + s.id in next) next[GATES_PREFIX + s.id] = digest;
  }
  return next;
}
