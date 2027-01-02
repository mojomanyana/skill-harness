import { isPracticePrompt } from "./harvest.js";
import { createHash } from "node:crypto";
import {
  existsSync, rmSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readAuthoring, writeAtomic } from "./authoring.js";
import yaml from "js-yaml";
import { parseSpec } from "./spec.js";
import { sourceHashes } from "./sources.js";
import { score } from "./score.js";
import { evaluateOutputGates, finalAssistantMessage } from "./seeded.js";
import { modelProfileKey, type ModelCallObservation, type ModelRef } from "./adapters/types.js";
import { effectiveVerdicts, transcriptPath, validateResults } from "./results.js";
import { requestedSubject, summarizeRun } from "./run-summary.js";
import { observedJudgment } from "./criterion-dimensions.js";
import { judgeResemblesSubject } from "./grade.js";

export interface ImprovementInput {
  change: string;
  appliesWhen: string;
  doesNotApplyWhen: string;
  reconsiderWhen: string;
  evidence: { reference: unknown; excerptSha256: string; bytes: number; contextKey?: string };
}
/** Names what was too large and what to do; it contains no text of the project, so it may be shown. */
export class SizeLimitError extends Error {}
/** A rule with its reasons and examples. More belongs into a file beside the skill. */
const MAX_TEXT_BYTES = 100_000;
/** The selected memory itself: only its digest and size are kept here. */
const MAX_EVIDENCE_BYTES = 1_048_576;
const MAX_REFERENCE_BYTES = 100_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_CASES = 300;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
const bounded = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(value))
    throw Error(`Invalid ${label}`);
  const size = Buffer.byteLength(value);
  if (size > MAX_TEXT_BYTES)
    throw new SizeLimitError(
      `The text of ${label} has ${size} bytes; at most ${MAX_TEXT_BYTES} are possible. Put long material into a file beside the skill and name that file here`,
    );
  return value;
};
function noLinks(path: string) {
  for (let selected = resolve(path); ; selected = dirname(selected)) {
    try {
      if (lstatSync(selected).isSymbolicLink())
        throw Error("Improvement storage cannot follow symlinks");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dirname(selected) === selected) break;
  }
}
function boundedFile(path: string) {
  noLinks(path);
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw Error("Improvement target must be a regular file");
    if (info.size > MAX_FILE_BYTES)
      throw new SizeLimitError(
        `${basename(path)} has ${info.size} bytes; a file of a skill proposal may have at most ${MAX_FILE_BYTES}. Split it into smaller files`,
      );
    const buffer = Buffer.alloc(Number(info.size) + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fstatSync(fd),
      named = lstatSync(path);
    if (
      size !== info.size ||
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      named.ino !== info.ino ||
      named.dev !== info.dev ||
      named.isSymbolicLink()
    )
      throw Error("Improvement target changed during read");
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}
function exactKeys(value: unknown, keys: string[]): asserts value is Record<string, any> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join("|") !== [...keys].sort().join("|")
  )
    throw Error("Invalid improvement record shape");
}
/** Only opaque Bookie handles may survive inspection after source access changes. */
function validateReference(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid evidence reference");
  const ref = value as Record<string, unknown>;
  const digest = (id: unknown) => typeof id === "string" && /^sha256:[a-f0-9]{64}(?![\s\S])/.test(id);
  if (ref.kind === "context") {
    exactKeys(
      ref,
      ref.inputIds === undefined ? ["kind", "bundleId"] : ["kind", "bundleId", "inputIds"],
    );
    if (!digest(ref.bundleId)) throw Error("Invalid evidence context identity");
    if (
      ref.inputIds !== undefined &&
      (!Array.isArray(ref.inputIds) ||
        ref.inputIds.length < 1 ||
        ref.inputIds.length > 1_000 ||
        new Set(ref.inputIds).size !== ref.inputIds.length ||
        ref.inputIds.some(
          (id) => typeof id !== "string" || !/^(?:PRJ|TSK|DOC|RSC|DSN|ACT|EVD|PER)-[0-7][0-9A-HJKMNP-TV-Z]{25}(?![\s\S])/.test(id),
        ))
    ) {
      throw Error("Invalid evidence input identity");
    }
  } else if (ref.kind === "producer") {
    exactKeys(ref, ["kind", "registrationId", "part"]);
    if (
      !digest(ref.registrationId) ||
      !["final", "partial", "manifest"].includes(ref.part as string)
    )
      throw Error("Invalid evidence producer identity");
  } else {
    throw Error("Unsupported evidence reference");
  }
}
function checkKey(evidence: ImprovementInput["evidence"]) {
  if (evidence.contextKey !== undefined)
    need(typeof evidence.contextKey === "string" && /^sha256:[0-9a-f]{64}$/.test(evidence.contextKey) &&
      (evidence.reference as { kind?: string })?.kind === "context");
}
function validateStored(proposal: any, name: string, skillPath: string) {
  exactKeys(proposal, [
    "schema",
    "purpose",
    "name",
    "target",
    "change",
    "appliesWhen",
    "doesNotApplyWhen",
    "reconsiderWhen",
    "evidence",
    "untrusted",
    "accepted",
    "modelQualityEvaluated",
    "trainingEligible",
  ]);
  exactKeys(proposal.target, ["path", "sha256"]);
  exactKeys(proposal.evidence, ["reference", "excerptSha256", "bytes", ...(proposal.evidence?.contextKey !== undefined ? ["contextKey"] : [])]);
  checkKey(proposal.evidence as ImprovementInput["evidence"]);
  if (
    proposal.schema !== 1 ||
    proposal.purpose !== "skill-improvement-proposal" ||
    proposal.name !== name ||
    proposal.target.path !== skillPath ||
    !/^[a-f0-9]{64}$/.test(proposal.target.sha256) ||
    proposal.untrusted !== true ||
    proposal.accepted !== false ||
    proposal.modelQualityEvaluated !== false ||
    proposal.trainingEligible !== false
  )
    throw Error("Invalid improvement record or approval claim");
  for (const key of ["change", "appliesWhen", "doesNotApplyWhen", "reconsiderWhen"])
    bounded(proposal[key], key);
  if (
    !/^[a-f0-9]{64}$/.test(proposal.evidence.excerptSha256) ||
    !Number.isSafeInteger(proposal.evidence.bytes) ||
    proposal.evidence.bytes < 1 ||
    proposal.evidence.bytes > MAX_EVIDENCE_BYTES ||
    Buffer.byteLength(stable(proposal.evidence.reference) ?? "") > MAX_REFERENCE_BYTES
  )
    throw Error("Invalid improvement evidence");
  validateReference(proposal.evidence.reference);
}

/** Records a proposal only. It does not change a skill, authoring answers, labels or adoption state. */
export function recordImprovementProposal(root: string, name: string, input: ImprovementInput) {
  const state = readAuthoring(root, name);
  const skillPath = join(state.skillDir, "SKILL.md");
  const targetSha256 = sha(boundedFile(skillPath));
  if (
    !input.evidence ||
    !/^[a-f0-9]{64}$/.test(input.evidence.excerptSha256) ||
    !Number.isSafeInteger(input.evidence.bytes) ||
    input.evidence.bytes < 1 ||
    input.evidence.bytes > MAX_EVIDENCE_BYTES
  )
    throw Error("Improvement requires bounded exact evidence identity");
  validateReference(input.evidence.reference);
  checkKey(input.evidence);
  const reference = stable(input.evidence.reference);
  if (!reference || Buffer.byteLength(reference) > MAX_REFERENCE_BYTES)
    throw Error("Evidence reference exceeds bound");
  const body = {
    schema: 1,
    purpose: "skill-improvement-proposal",
    name,
    target: { path: skillPath, sha256: targetSha256 },
    change: bounded(input.change, "change"),
    appliesWhen: bounded(input.appliesWhen, "applicability"),
    doesNotApplyWhen: bounded(input.doesNotApplyWhen, "exclusions"),
    reconsiderWhen: bounded(input.reconsiderWhen, "reconsideration"),
    evidence: {
      reference: JSON.parse(reference),
      ...(input.evidence.contextKey ? { contextKey: input.evidence.contextKey } : {}),
      excerptSha256: input.evidence.excerptSha256,
      bytes: input.evidence.bytes,
    },
    untrusted: true,
    accepted: false,
    modelQualityEvaluated: false,
    trainingEligible: false,
  };
  const bytes = stable(body) + "\n",
    id = sha(bytes);
  const directory = join(resolve(root), ".skill-harness", "authoring", name, "improvements");
  noLinks(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, id + ".json");
  let status = "recorded";
  try {
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!boundedFile(file).equals(Buffer.from(bytes)))
      throw Error("Existing improvement record conflicts");
    status = "reused";
  }
  return {
    status,
    id,
    path: file,
    proposal: body,
    providerCalls: 0,
    next: "Use the existing authoring draft, calibration, comparison and explicit adoption workflow. Reuse only evidence whose exact dependencies still match.",
  };
}

/** Reopens only this named proposal and reports whether its target still matches. No discovery scan. */
export function inspectImprovementProposal(root: string, name: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid improvement identity");
  const state = readAuthoring(root, name),
    directory = join(resolve(root), ".skill-harness", "authoring", name, "improvements");
  const bytes = boundedFile(join(directory, id + ".json"));
  if (sha(bytes) !== id) throw Error("Improvement identity changed");
  const proposal = JSON.parse(bytes.toString("utf8"));
  validateStored(proposal, name, join(state.skillDir, "SKILL.md"));
  // Authored proposal text can derive from protected memory. Inspection exposes
  // handles and applicability status, not a second unguarded memory replay path.
  return {
    id,
    name,
    sourceReference: proposal.evidence.reference,
    ...(proposal.evidence.contextKey ? { contextKey: proposal.evidence.contextKey } : {}),
    targetMatches: sha(boundedFile(proposal.target.path)) === proposal.target.sha256,
    sourceCurrentness: "requires-resolver",
    adoption: "not-authorized",
    providerCalls: 0,
  };
}

type Trial = { root: string; name: string; id: string };
type Source = Omit<ImprovementInput["evidence"], "reference">;
function need(ok: unknown): asserts ok {
  if (!ok) throw Error("Skill trial changed, incomplete or outside its approved scope");
}
function selected(t: Trial) {
  const state = readAuthoring(t.root, t.name);
  need(/^[a-f0-9]{64}$/.test(t.id) && state.skillDir === join(resolve(t.root), "skills", t.name));
  const dir = join(resolve(t.root), ".skill-harness", "authoring", t.name);
  const base = join(dir, "improvements", t.id);
  const target = join(state.skillDir, "SKILL.md");
  noLinks(base);
  const candidate = join(base, "skills", t.name, "SKILL.md");
  const record = join(base, "decision.json");
  return { dir, base, target, candidate, record };
}
function contents(t: Trial, source: Source) {
  const paths = selected(t);
  const file = boundedFile(paths.base + ".json");
  need(sha(file) === t.id);
  const p = JSON.parse(file.toString());
  validateStored(p, t.name, paths.target);
  need(p.evidence.contextKey === source.contextKey && p.evidence.excerptSha256 === source.excerptSha256 && p.evidence.bytes === source.bytes);
  const original = boundedFile(paths.target);
  need(sha(original) === p.target.sha256 && Buffer.from(original.toString()).equals(original));
  const addition = ["", "", "## Reviewed guidance", p.change, "Applies when " + p.appliesWhen,
    "Exclude when " + p.doesNotApplyWhen, "Reconsider when " + p.reconsiderWhen, ""].join("\n");
  need(!/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x7f-\x9f]/u.test(addition));
  return { paths, addition, after: original.toString() + addition, before: sha(original), size: original.length };
}
function locked<T>(t: Trial, run: () => T) {
  const lock = join(selected(t).dir, "apply.lock");
  writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
  try { return run(); } finally { rmSync(lock); }
}

// Freeze the proposed instructions before the reviewer supplies new work.
// No previous case, chat, source excerpt or installation is copied into a trial.
export function stageSkillTrial(t: Trial, source: Source) {
  return locked(t, () => {
    const { paths, after } = contents(t, source);
    mkdirSync(paths.base, { mode: 0o700 });
    mkdirSync(dirname(paths.candidate), { recursive: true, mode: 0o700 });
    writeFileSync(paths.candidate, after, { flag: "wx", mode: 0o600 });
    const seal = { id: t.id, candidate: sha(after), frozen: Date.now() };
    writeFileSync(join(paths.base, "seal.json"), stable(seal), { flag: "wx", mode: 0o600 });
    return { directory: paths.base, ...seal };
  });
}

function trialInputs(t: Trial, source: Source) {
  const { paths, after, before, size, addition } = contents(t, source);
  need(!existsSync(paths.record) && boundedFile(paths.candidate).equals(Buffer.from(after)));
  const seal = JSON.parse(boundedFile(join(paths.base, "seal.json")).toString());
  need(seal.id === t.id && seal.candidate === sha(after) && Number.isSafeInteger(seal.frozen) && seal.frozen > 0);
  const specPath = join(paths.base, "specification.yaml");
  const raw = boundedFile(specPath);
  const spec = parseSpec(raw.toString(), specPath);
  if (spec.scenarios.length > MAX_CASES)
    throw new SizeLimitError(`The case file has ${spec.scenarios.length} cases; at most ${MAX_CASES} are possible, because every case starts up to four paid requests. Use a case file with fewer cases`);
  need(spec.skill === t.name && spec.scenarios.some(s => /^B/i.test(s.id)));
  for (const s of spec.scenarios) {
    need(/^[a-zA-Z0-9_-]+$/.test(s.id) && s.mode === "inline" && s.workspace === "none" &&
      !s.extensions?.length && !s.fixture && !s.systemPromptFile && !s.judgeReferences?.length &&
      !s.traceAssert && s.tools?.length === 0 && s.turns.length === 1 && !isPracticePrompt(s.turns[0]) &&
      (s.reps ?? 1) === 1 && !/^\s*[@-]/.test(s.turns[0]) && !!s.assert?.output_matches?.length &&
      Object.keys(s.assert).every(k => k === "output_matches" || k === "output_excludes"));
  }
  need(new Set(spec.scenarios.map(s => s.id.toLowerCase())).size === spec.scenarios.length);
  return { paths, after, before, size, addition, seal, raw, spec, specPath };
}

// Planning is free. Bind both sides to one sealed skill and the exact case file
// before any model launches. A finished pair never authorizes adoption.
export function planSkillPair(t: Trial, source: Source) {
  const { paths, seal, raw, spec, specPath } = trialInputs(t, source);
  const key = sha(stable([seal, sha(raw)]));
  return { key, spec, specPath, directory: paths.base, baseline: dirname(paths.target), proposed: dirname(paths.candidate) };
}

// An interruption is diagnostic only. Never use it as a score, authority or a
// restart point. Details require the same current source and sealed case file.
export function unfinishedSkillPair(t: Trial) {
  const { base, record } = selected(t);
  const pair = join(base, "pair");
  return !existsSync(record) && existsSync(pair) && !existsSync(join(pair, "complete"));
}

const stopReasons = {
  timeout: "Pi reported a process timeout.",
  capacity: "A local resource limit stopped Pi.",
  output: "Pi exceeded the process output limit.",
  provider: "The provider reported a failure.",
  truncated: "Pi reported a truncated response.",
  aborted: "Pi reported an aborted response.",
  empty: "Pi returned no answer.",
  delivery: "Pi did not confirm a complete response.",
  profile: "The selected model could not be verified.",
  invalid: "The grade could not be validated.",
  suspect: "The grade conflicts with its individual votes.",
  unknown: "No reliable outcome was available.",
} as const;

export interface SkillPairStop {
  side: "baseline" | "proposed";
  position: number;
  role: "answer" | "grade";
  cause: keyof typeof stopReasons;
}

export function skillPairNotice(plan: ReturnType<typeof planSkillPair>, stop?: SkillPairStop) {
  const path = join(plan.directory, "pair", "pending", "stop.json");
  const generic = "Comparison incomplete. It may still be running. No adoption or automatic repeat.";
  try {
    noLinks(path);
    const encode = ({ key, side, position, role, cause }: SkillPairStop & { key: string }) => {
      need(key === plan.key && /^[0-9a-f]{64}$/.test(key) && (side === "baseline" || side === "proposed") &&
        Number.isSafeInteger(position) && position > 0 && position <= plan.spec.scenarios.length &&
        (role === "answer" || role === "grade") && typeof cause === "string" && Object.hasOwn(stopReasons, cause));
      return stable({ key, side, position, role, cause });
    };
    if (stop) writeFileSync(path, encode({ ...stop, key: plan.key }), { flag: "wx", mode: 0o600 });
    const saved = boundedFile(path);
    if (saved.length > 256) return generic;
    const record = JSON.parse(saved.toString());
    if (!saved.equals(Buffer.from(encode(record)))) return generic;
    const { side, position, role, cause }: SkillPairStop = record;
    return "Comparison stopped. " + (side === "baseline" ? "Original" : "Proposed") +
      " · case #" + position + " of " + plan.spec.scenarios.length + " · " + role + ". " +
      stopReasons[cause] + " No adoption or automatic repeat.";
  } catch { return generic; }
}

// Each request must have finished on the expected model.
export function matchesTrialCall(call: ModelCallObservation | undefined, expected: ModelRef) {
  return call?.status === "complete" && modelProfileKey(call.requested) === modelProfileKey(expected) &&
    call.observedModels.length === 1 && call.observedModels[0].provider === expected.provider &&
    call.observedModels[0].model === expected.model;
}
export function compareSkillTrial(t: Trial, source: Source) {
  const { paths, after, before, size, addition, seal, raw, spec } = trialInputs(t, source);
  const artifacts: string[] = [];
  // A started run can never fall back to a different imported comparison.
  const pair = join(paths.base, "pair");
  const native = existsSync(pair);
  const folder = native ? join(pair, "complete") : paths.base;
  if (native) need(boundedFile(join(folder, "inputs")).toString() === sha(stable([seal, sha(raw)])));
  function side(label: string, skill: string) {
    const dir = join(folder, label);
    const data = boundedFile(join(dir, "results.yaml"));
    const run = validateResults(yaml.load(data.toString()));
    const at = Date.parse(run.timestamp);
    const subject = requestedSubject(run);
    need(at > seal.frozen && at <= Date.now() && run.mode === "force" && run.harness === "pi" &&
      run.skill === t.name && !run.partial && !run.arm && run.scenarios.length === spec.scenarios.length &&
      subject.model && run.judge.model && subject.model !== run.judge.model && !judgeResemblesSubject(run.judge, subject));
    need(stable(run.source_hashes) === stable(sourceHashes({ skillDir: dirname(skill), specDir: paths.base,
      scenarios: spec.scenarios, judgePersona: spec.judge_persona })));
    artifacts.push(sha(data));
    for (const s of spec.scenarios) {
      const row = run.scenarios.find(r => r.id === s.id);
      need(row && row.suspect === false && row.override === null && (row.reps ?? 1) === 1 && !row.adjudication &&
        ["FAIL", "PASS"].includes(row.judge_verdict) && ["FAIL", "PASS"].includes(row.objective?.status ?? "") &&
        row.metrics?.judge_rejudge_calls === 0 && row.metrics.total_reps === 1);
      const text = boundedFile(transcriptPath(dir, s.id, run.mode));
      const body = text.toString();
      need(body.replace(/^>>> USER(?: \(turn 1\/1\))?:[ \t]*\r?\n/, "").split(/^<<< ASSISTANT:/m)[0].trim() === s.turns[0].trim());
      const answer = finalAssistantMessage(body, s);
      need(answer && sha(answer) === row.objective?.output_sha256);
      const gate = evaluateOutputGates(s, body);
      need(gate.status === row.objective?.status && gate.outputSha256 === row.objective?.output_sha256);
      const calls = row.subject_calls;
      need(calls?.length === 1 && calls[0].turn === 0 && calls[0].repetition === 0 &&
        matchesTrialCall(calls[0].observation, subject));
      // A failed check ends that case. Both sides can use the same models
      // yet legitimately have different numbers of grades.
      if (gate.status === "FAIL") {
        need(row.judge_verdict === "FAIL" && !row.rep_judgments?.length && row.metrics.judge_calls === 0);
      } else {
        const panels = row.rep_judgments;
        need(panels?.length === 1 && panels[0].repetition === 0 && panels[0].recorded_verdict === row.judge_verdict &&
          panels[0].judgments.length === 1 && row.metrics.judge_calls === 1);
        const judgment = panels[0].judgments[0];
        need(modelProfileKey(judgment.judge) === modelProfileKey(run.judge) && judgment.suspect === false &&
          judgment.verdict === row.judge_verdict && !judgment.judgeRetries && judgment.calls?.length === 1 &&
          matchesTrialCall(judgment.calls[0], run.judge));
        const grade = observedJudgment(dir, run, spec, s, [], 0, judgment, (root, name) => boundedFile(join(root, name)));
        need(grade.transcriptSha256 === sha(text));
        artifacts.push(grade.inputSha256, grade.responseSha256);
      }
      artifacts.push(sha(text));
    }
    const verdicts = effectiveVerdicts(run.scenarios);
    const grade = score(verdicts, { shipBar: spec.ship_bar, critical: spec.critical });
    const profile = [modelProfileKey(subject), modelProfileKey(run.judge)];
    // Only report the observations already verified for this pair. Use the
    // position in the frozen specification, never a user-supplied label.
    const detail = {
      cases: spec.scenarios.map(({ id }) => {
        const row = run.scenarios.find(s => s.id === id)!;
        return row.objective?.status === "FAIL" ? "check" : row.judge_verdict === "FAIL" ? "grade" : "pass";
      }),
      usage: summarizeRun(run).usage,
    };
    return { profile: [run.schema, run.harness_cli_version, profile], grade, verdicts, detail };
  }
  const a = side("baseline", paths.target);
  const b = side("proposed", paths.candidate);
  need(stable(a.profile) === stable(b.profile));
  const regressions = a.verdicts.filter(v => v.verdict === "PASS" &&
    b.verdicts.find(w => w.id === v.id)?.verdict !== "PASS").length;
  const eligible = !regressions && b.grade.ship && !b.grade.criticalFails && b.grade.passed > a.grade.passed;
  const binding = { id: t.id, before, size, after: sha(after), receipt: sha(stable([seal, sha(raw), artifacts])) };
  return { binding, addition, baseline: a.grade.passed, candidate: b.grade.passed, total: spec.scenarios.length,
    regressions, eligible, independenceVerified: false, trainingEligible: false,
    evidence: { original: a.detail, proposed: b.detail } };
}

// The interactive operator alone attests to independent case selection and review.
// A stored receipt provides integrity against drift, never authority to resume a write.
export function decideSkillTrial(t: Trial, source: Source, receipt: string, choice: "reject" | "adopt") {
  return locked(t, () => {
    const { binding, eligible } = compareSkillTrial(t, source);
    need(receipt === binding.receipt && (choice === "reject" || (choice === "adopt" && eligible)));
    const { paths, after } = contents(t, source);
    need(binding.after === sha(after));
    writeFileSync(paths.record, stable({ ...binding, choice }), { flag: "wx", mode: 0o600 });
    if (choice === "adopt") writeAtomic(paths.target, after, binding.before);
    return choice;
  });
}

export function skillTrialStatus(t: Trial) {
  const paths = selected(t);
  const record = boundedFile(paths.record);
  const item = JSON.parse(record.toString());
  need(item.id === t.id && ["adopt", "reject"].includes(item.choice) && Number.isSafeInteger(item.size) && item.size > 0);
  const bytes = boundedFile(paths.target);
  const current = sha(bytes);
  const state = current === item.before ? (item.choice === "reject" ? "rejected" : "original") :
    current === item.after && item.choice === "adopt" ? "adopted" : "changed";
  return { state, receipt: sha(record) };
}

// The exact original bytes are a prefix. Withdrawal needs no memory read or backup.
export function withdrawSkillTrial(t: Trial, receipt: string) {
  return locked(t, () => {
    const current = skillTrialStatus(t);
    need(current.state === "adopted" && current.receipt === receipt);
    const paths = selected(t);
    const record = boundedFile(paths.record);
    const item = JSON.parse(record.toString());
    const file = boundedFile(paths.target);
    const original = file.subarray(0, item.size);
    const proposal = boundedFile(paths.base + ".json");
    need(sha(proposal) === t.id && JSON.parse(proposal.toString()).target.sha256 === item.before &&
      file.subarray(item.size).toString().startsWith("\n\n## Reviewed guidance\n") &&
      sha(record) === receipt && sha(file) === item.after && sha(original) === item.before &&
      original.length < file.length && Buffer.from(original.toString()).equals(original));
    writeAtomic(paths.target, original.toString(), item.after);
  });
}
