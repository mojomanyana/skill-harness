import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failedCheck } from "../src/grade.js";
import { runSkillModel } from "../src/run.js";
import { regradeRun } from "../src/regrade.js";
import { regateRun } from "../src/regate.js";
import { reportCriterionDimensions } from "../src/criterion-dimensions.js";
import { traceSha256 } from "../src/execution-trace.js";
import { EXECUTION_TRACE_VERSION, type ExecutionTraceV1 } from "../src/capture-trace-types.js";
import { loadSpec, type Spec } from "../src/spec.js";
import { transcriptPath } from "../src/results.js";
import type { HarnessAdapter } from "../src/adapters/types.js";

/**
 * Users commit their runs. Git on Windows, or an editor there, can give the saved
 * files Windows line ends, and a verdict must not depend on that.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ANSWER = "Done.\n\nThe file says changed.";
const model = { provider: "fixture", model: "subject" }, judge = { provider: "local", model: "judge" };

/** One case that passed its checks and one that did not, run and saved; the judge says yes to everything, and only the first may reach it. */
async function savedRun(lineEnds: "LF" | "CRLF") {
  const dir = mkdtempSync(join(tmpdir(), "sh-line-ends-")); dirs.push(dir);
  const specDir = join(dir, "tests"), specPath = join(specDir, "specification.yaml");
  mkdirSync(join(specDir, "fix"), { recursive: true });
  writeFileSync(join(specDir, "fix", "a.txt"), "before\n");
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: d\n---\n\nWrite code.\n");
  const scenario = (id: string, needle: string) => ({ id, title: id, mode: "seeded", fixture: "fix", turns: ["Do it."], checklist: ["did it"],
    assert: { diff_contains: [needle], output_matches: ["^Done\\.\\n\\nThe file"] } });
  writeFileSync(specPath, JSON.stringify({ skill: "demo", judge_persona: "strict", ship_bar: { total: 2, min_pass: 1 },
    scenarios: [scenario("good", "changed"), scenario("bad", "never written")] }));
  const prompts: string[] = [];
  const adapter: HarnessAdapter = {
    name: "fake", preferStructured: true, available: async () => true, version: async () => "1.0.4",
    run: async () => { throw new Error("structured only"); },
    runStructured: async (req) => {
      writeFileSync(join(req.cwd, "a.txt"), "changed\ntwice\n");
      const trace: ExecutionTraceV1 = { trace_version: EXECUTION_TRACE_VERSION, pi_version: "1.0.4", subject: model, scenario_id: req.scenarioId!, mode: req.mode, rep: 0, turn: 0,
        final_text: ANSWER, final_status: "complete", changed_paths: null, cost_usd: null, tool_calls: [] };
      return { transcript: `>>> USER:\nDo it.\n\n<<< ASSISTANT:\n${ANSWER}\n`, traces: [{ ...trace, trace_sha256: traceSha256(trace) }] };
    },
    judge: async (req) => {
      prompts.push(req.prompt);
      if (req.prompt.includes("MISSING")) throw new Error("a case whose checks failed must not reach the judge");
      return JSON.stringify({ votes: [{ criterion: 1, vote: "PASS", reason: "ok" }], verdict: "PASS", reason: "ok" });
    },
  };
  const spec = loadSpec(specPath);
  const { runDir, results } = await runSkillModel({ spec, skillDir: dir, specPath, adapter, mode: "force", model, modelToken: "fixture:subject", judge, timestamp: "2026-01-01T00:00:00.000Z" });
  expect(results.scenarios.map(s => s.judge_verdict)).toEqual(["PASS", "FAIL"]);
  expect(prompts).toHaveLength(1);
  if (lineEnds === "CRLF") {
    for (const file of readdirSync(runDir, { withFileTypes: true })) {
      if (file.isFile()) writeFileSync(join(runDir, file.name), readFileSync(join(runDir, file.name), "utf8").replaceAll("\n", "\r\n"));
    }
  }
  return { spec, specDir, runDir, adapter, judge, prompts };
}

describe.each(["LF", "CRLF"] as const)("a saved run with %s line ends", (lineEnds) => {
  it("is graded again as it was run", async () => {
    const run = await savedRun(lineEnds);
    const again = await regradeRun(run);
    expect(again.scenarios.map(s => [s.judge_verdict, s.judge_reason])).toEqual([["PASS", "ok"], ["FAIL", 'diff_contains "never written": MISSING']]);
    expect(run.prompts).toHaveLength(2);
    expect(run.prompts[1]).toBe(run.prompts[0]);
    const report = reportCriterionDimensions(run.runDir, run.spec, run.specDir);
    expect(report.scenarios[0].repetitions[0].judgment?.transcriptArtifact).toBe("good.force.txt");
  });

  it("keeps its verdicts when its checks are made again, and the judge sees a repaired one", async () => {
    const run = await savedRun(lineEnds);
    const same = await regateRun(run);
    expect(same.results.scenarios.map(s => [s.judge_verdict, s.objective?.status])).toEqual([["PASS", "PASS"], ["FAIL", "PASS"]]);
    expect(same.judgeCalls).toBe(0);
    expect(readFileSync(transcriptPath(run.runDir, "bad", "force"), "utf8")).not.toContain("\r");
    const repaired: Spec = { ...run.spec, scenarios: run.spec.scenarios.map(s => ({ ...s, assert: { ...s.assert, diff_contains: ["changed\n+twice"] } })) };
    const after = await regateRun({ ...run, spec: repaired });
    expect(after.results.scenarios.map(s => s.judge_verdict)).toEqual(["PASS", "PASS"]);
    expect(after.judgeCalls).toBe(1);
  });
});

it("a failed check is found with either line end, also when only its own lines have the other one", () => {
  const text = 'Lead\n=== SEEDED GATES ===\n  post_test "example": FAIL\n=== STAGED DIFF ===\nordinary\n';
  const failed = { verdict: "FAIL", reason: 'post_test "example": FAIL' };
  for (const saved of [text, text.replaceAll("\n", "\r\n"), text.replace("GATES ===\n", "GATES ===\r\n"), text.replace("DIFF ===\n", "DIFF ===\r\n")]) expect(failedCheck(saved)).toEqual(failed);
  expect(failedCheck(text.replace("FAIL", "PASS").replaceAll("\n", "\r\n"))).toBeNull();
});
