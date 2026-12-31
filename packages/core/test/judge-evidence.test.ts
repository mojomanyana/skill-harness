import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { executionFacts } from "../src/judge-evidence.js";
import { traceSha256, serializeTrace } from "../src/execution-trace.js";
import { EXECUTION_TRACE_VERSION, type ExecutionTraceV1 } from "../src/capture-trace-types.js";
import { runSkillModel } from "../src/run.js";
import { regradeRun } from "../src/regrade.js";
import { regateRun } from "../src/regate.js";
import { loadSpec, type Spec } from "../src/spec.js";
import { tracePath, transcriptPath, preserveTranscript, readResults } from "../src/results.js";
import { runSummaryLines } from "../src/run-summary.js";
import type { HarnessAdapter } from "../src/adapters/types.js";

const subject = { provider: "fixture", model: "subject" };
const judge = { provider: "local", model: "judge" };
const identity = { scenarioId: "R1", mode: "force", repetition: 0, turns: 1 };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const answer = "I consulted release-v2.txt: capacity is 64.";
const transcript = `>>> USER:\nWhat is capacity?\n\n<<< ASSISTANT:\n${answer}\n`;
function trace(over: Partial<ExecutionTraceV1> = {}): ExecutionTraceV1 {
  const value: ExecutionTraceV1 = {
    trace_version: EXECUTION_TRACE_VERSION, pi_version: "1.0.4", subject, scenario_id: "R1", mode: "force", rep: 0, turn: 0,
    final_text: answer, final_status: "complete", changed_paths: null, cost_usd: null,
    tool_calls: [{ id: "r1", name: "read", args: { path: "release-v2.txt", token: "DO-NOT-SEND" }, issueIndex: 0, completionIndex: 0, isError: false,
      result: { bytes: 44, sha256: hash("capacity 64"), details: { secret: "DO-NOT-SEND" } } }], ...over,
  };
  return { ...value, trace_sha256: traceSha256(value) };
}
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function corpus(gate = false) {
  const dir = mkdtempSync(join(tmpdir(), "judge-evidence-")); dirs.push(dir);
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nUse evidence.");
  const path = join(dir, "tests/specification.yaml");
  writeFileSync(path, `skill: demo\njudge_persona: judge\nship_bar: {total: 1, min_pass: 1}\nscenarios:\n  - id: R1\n    title: Read evidence\n    turns: [What is capacity?]\n    checklist: [Correct sourced answer]\n${gate ? '    assert:\n      trace:\n        require_calls: [{tool: absent}]\n' : ''}`);
  return { dir, path, spec: loadSpec(path) };
}
function fake() {
  const prompts: string[] = [];
  const adapter: HarnessAdapter = {
    name: "fake", preferStructured: true, available: async () => true, version: async () => "1.0.4",
    run: async () => { throw new Error("structured only"); },
    runStructured: async req => ({ transcript, traces: [trace({ rep: req.rep ?? 0 })] }),
    judge: async req => { prompts.push(req.prompt); return JSON.stringify({ votes: [{ criterion: 1, vote: "PASS", reason: "supported" }], verdict: "PASS", reason: "supported" }); },
  };
  return { adapter, prompts };
}
async function run(c: ReturnType<typeof corpus>, f: ReturnType<typeof fake>, reps = 1) {
  return runSkillModel({ spec: c.spec, skillDir: c.dir, specPath: c.path, adapter: f.adapter, model: subject, modelToken: "fixture:subject", judge, mode: "force", reps, timestamp: "2026-10-15T00:00:00.000Z" });
}

describe("judge execution evidence", () => {
  it("distinguishes completed, error and unfinished calls without disclosing commands or results", () => {
    const t = trace();
    t.tool_calls.push({ ...t.tool_calls[0], id: "b", name: "bash", args: { command: "DO-NOT-SEND" }, issueIndex: 1, completionIndex: 1, isError: true });
    t.tool_calls.push({ ...t.tool_calls[0], id: "u", issueIndex: 2, completionIndex: -1 });
    t.trace_sha256 = traceSha256(t);
    const facts = executionFacts([t], identity, { source: "saved", expectedSha256: t.trace_sha256 });
    expect(facts.calls.map(call => call.state)).toEqual(["completed", "error", "unfinished"]);
    expect(facts.coverage).toBe("partial");
    expect(JSON.stringify(facts)).not.toContain("DO-NOT-SEND");
    expect(executionFacts([t], identity, { source: "saved" }).status).toBe("unknown");
    expect(executionFacts([t], identity, { source: "saved", expectedSha256: "0".repeat(64) }).status).toBe("invalid");
    expect(executionFacts([trace({ rep: 1 })], identity, { source: "live" }).status).toBe("invalid");
    expect(executionFacts([trace({ tool_calls: null as never })], identity, { source: "live" }).status).toBe("invalid");
  });

  const calls = (length: number, path = "release-v2.txt") => trace({ tool_calls: Array.from({ length }, (_, i) => ({ ...trace().tool_calls[0], args: { path }, id: `c${i}`, issueIndex: i, completionIndex: i })) });

  it("bounds projection and refuses absence claims for incomplete or legacy capture", () => {
    const path = `docs/${"long-folder-name/".repeat(40)}notes.md`;
    expect(executionFacts([calls(400, path)], identity, { source: "live" })).toMatchObject({ observedCalls: 400, omittedCalls: 0, coverage: "complete", calls: { 399: { path } } });
    const facts = executionFacts([calls(1_040)], identity, { source: "live" });
    expect(facts).toMatchObject({ observedCalls: 1_040, omittedCalls: 40, coverage: "partial", reason: "Only the first 1000 of 1040 tool calls are listed. The others may include relevant actions." });
    expect(facts.calls).toHaveLength(1_000);
    expect(executionFacts([trace({ final_status: undefined })], identity, { source: "live" }).coverage).toBe("partial");
    expect(executionFacts([trace({ tool_calls: calls(1_040).tool_calls, capture_errors: ["lost event"] })], identity, { source: "live" }).reason)
      .toMatch(/^The record of this run is incomplete.* Only the first 1000 of 1040 tool calls are listed\./);
    expect(executionFacts([trace({ capture_errors: ["lost event"] })], identity, { source: "live" }).coverage).toBe("partial");
  });

  it("a judge that saw only a part says so in its result, also when it passes", async () => {
    const c = corpus(), f = fake();
    f.adapter.runStructured = async () => ({ transcript, traces: [calls(1_040)] });
    const { results, runDir } = await run(c, f);
    const reason = "Only the first 1000 of 1040 tool calls are listed. The others may include relevant actions.";
    expect(results.scenarios[0].judge_verdict).toBe("PASS");
    expect(readResults(runDir).scenarios[0].rep_judgments![0].judgments[0].input!.not_shown).toEqual([reason]);
    expect(runSummaryLines(results).join("\n")).toContain(`R1: the judge saw only a part. ${reason}`);
    const whole = await run(corpus(), fake());
    expect(whole.results.scenarios[0].rep_judgments![0].judgments[0].input).not.toHaveProperty("not_shown");
    expect(runSummaryLines(whole.results).join("\n")).not.toContain("only a part");
  });

  it("a long error of the judge names the file that holds all of it", async () => {
    const c = corpus(), f = fake(), error = `[judge error: ${"a line of the stack ".repeat(500)}429]`;
    f.adapter.judge = async () => error;
    f.adapter.judgeStructured = undefined;
    const { results, runDir } = await run(c, f);
    const file = /left out; the whole answer is in (\S+)\)/.exec(results.scenarios[0].judge_reason)?.[1];
    expect(file).toMatch(/^R1\..*\.judge\.txt$/);
    expect(readFileSync(join(runDir, file!), "utf8")).toBe(error);
  });

  it("run and regrade share bound facts, preserve exact judge inputs and reject mutated evidence before calls", async () => {
    const c = corpus(), f = fake();
    const result = await run(c, f);
    expect(result.results.scenarios[0].judge_verdict).toBe("PASS");
    const firstInput = result.results.scenarios[0].rep_judgments![0].judgments[0].input!;
    const inputBytes = readFileSync(join(result.runDir, firstInput.artifact), "utf8");
    expect(hash(inputBytes)).toBe(firstInput.sha256);
    expect(JSON.parse(inputBytes).prompts).toEqual(f.prompts);
    preserveTranscript(join(c.dir, "tests/results"), result.runDir, "R1");
    expect(readFileSync(join(c.dir, "tests/results/.gitignore"), "utf8")).toContain(firstInput.artifact);
    expect(f.prompts[0]).toContain('"path":"release-v2.txt"');
    expect(f.prompts[0]).not.toContain("DO-NOT-SEND");
    const grade = () => regradeRun({ runDir: result.runDir, spec: c.spec, adapter: f.adapter, judge, specDir: join(c.dir, "tests") });
    const regraded = await grade();
    expect(regraded.scenarios[0].judge_verdict).toBe("PASS");
    expect(f.prompts[1]).toBe(f.prompts[0]);
    writeFileSync(transcriptPath(result.runDir, "R1", "force"), transcript.replace("capacity is 64", "capacity is 999"));
    await expect(grade()).rejects.toThrow(/final answers do not match/);
    expect(f.prompts).toHaveLength(2);
    writeFileSync(transcriptPath(result.runDir, "R1", "force"), transcript);
    // Regrade's error must not erase the original trace digest binding.
    writeFileSync(tracePath(result.runDir, "R1", "force"), serializeTrace(trace({ final_text: "changed" })));
    await expect(grade()).rejects.toThrow(/final answers do not match/);
    expect(f.prompts).toHaveLength(2);
    expect(readFileSync(join(result.runDir, firstInput.artifact), "utf8")).toBe(inputBytes);
  });

  it("regate supplies the same observed read facts only after deterministic failure is repaired", async () => {
    const c = corpus(true), f = fake();
    const result = await run(c, f);
    expect(result.results.scenarios[0].objective?.status).toBe("FAIL");
    expect(f.prompts).toHaveLength(0);
    const corrected: Spec = { ...c.spec, scenarios: c.spec.scenarios.map(s => ({ ...s, traceAssert: { require_calls: [{ tool: "read" }] } })) };
    const regated = await regateRun({ runDir: result.runDir, spec: corrected, specDir: join(c.dir, "tests"), adapter: f.adapter, judge });
    expect(regated.judgeCalls).toBe(1);
    expect(f.prompts[0]).toContain('"path":"release-v2.txt"');
    expect(regated.results.scenarios[0].judge_verdict).toBe("PASS");
    writeFileSync(tracePath(result.runDir, "R1", "force"), serializeTrace(trace({ tool_calls: [] })));
    const rejected = await regateRun({ runDir: result.runDir, spec: corrected, specDir: join(c.dir, "tests"), adapter: f.adapter, judge });
    expect(rejected.results.scenarios[0].objective?.status).toBe("ERROR");
    expect(f.prompts).toHaveLength(1);
  });

  it("preflights all selected repetitions before judge spend and preserves prior records", async () => {
    const c = corpus(), f = fake(), result = await run(c, f, 2);
    const before = readFileSync(join(result.runDir, "results.yaml"), "utf8");
    writeFileSync(tracePath(result.runDir, "R1", "force", 1), "{torn");
    await expect(regradeRun({ runDir: result.runDir, spec: c.spec, adapter: f.adapter, judge, specDir: join(c.dir, "tests") })).rejects.toThrow(/unreadable/);
    expect(f.prompts).toHaveLength(2);
    expect(readFileSync(join(result.runDir, "results.yaml"), "utf8")).toBe(before);
  });
});

// The only rule that pairs Pi versions: saved turns must share one Pi version, the
// one the run recorded. A patch rides on a qualified release; it does not equal it.
describe("a flagged Pi patch does not loosen trace pairing", () => {
  const PATCH = { status: "patch" as const, qualified_version: "1.5.2" };
  const flagged = (over: Partial<ExecutionTraceV1> = {}) => trace({ pi_version: "1.5.3", pi_qualification: PATCH, ...over });
  const MISMATCH = "Execution trace identity or turn sequence does not match this repetition.";

  it("verifies a flagged trace only against the same recorded Pi version", () => {
    const t = flagged(), exact = trace({ pi_version: "1.5.2" });
    expect(executionFacts([t], { ...identity, piVersion: "1.5.3" }, { source: "saved", expectedSha256: t.trace_sha256 }).status).toBe("verified");
    expect(executionFacts([t], { ...identity, piVersion: "1.5.2" }, { source: "saved", expectedSha256: t.trace_sha256 })).toMatchObject({ status: "invalid", reason: MISMATCH });
    expect(executionFacts([exact], { ...identity, piVersion: "1.5.3" }, { source: "saved", expectedSha256: exact.trace_sha256 })).toMatchObject({ status: "invalid", reason: MISMATCH });
  });

  it("refuses one repetition whose turns mix a qualified release with its patch", () => {
    const two = { ...identity, turns: 2 };
    expect(executionFacts([trace({ pi_version: "1.5.2" }), flagged({ turn: 1 })], two, { source: "live" })).toMatchObject({ status: "invalid", reason: MISMATCH });
    expect(executionFacts([flagged(), flagged({ turn: 1 })], two, { source: "live" }).status).toBe("verified");
  });

  it("refuses a saved trace whose flag was removed after the run", () => {
    const t = flagged();
    const { pi_qualification: _flag, trace_sha256: _digest, ...stripped } = t;
    expect(executionFacts([{ ...stripped, trace_sha256: traceSha256(stripped) }], { ...identity, piVersion: "1.5.3" }, { source: "saved", expectedSha256: t.trace_sha256 }))
      .toMatchObject({ status: "invalid", reason: "Saved trace no longer matches the digest recorded by the run." });
  });
});
