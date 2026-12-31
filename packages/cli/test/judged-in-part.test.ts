import { afterEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectReport, EXECUTION_TRACE_VERSION, loadSpec, runSkillModel, traceSha256,
  type ExecutionTraceV1, type HarnessAdapter,
} from "@skill-harness/core";
import { cmdGrade, cmdRegate } from "../src/cli.js";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const subject = { provider: "fixture", model: "subject" }, judge = { provider: "local", model: "judge" };
/** A run with 1,040 tool calls: more than the judge is shown. */
function trace(): ExecutionTraceV1 {
  const value: ExecutionTraceV1 = {
    trace_version: EXECUTION_TRACE_VERSION, pi_version: "1.0.4", subject, scenario_id: "R1", mode: "force", rep: 0, turn: 0,
    final_text: "All are read.", final_status: "complete", changed_paths: null, cost_usd: null,
    tool_calls: Array.from({ length: 1_040 }, (_, i) => ({ id: `r${i}`, name: "read", args: { path: `${i}.txt` }, issueIndex: i, completionIndex: i, isError: false,
      result: { bytes: 1, sha256: "a".repeat(64) } })),
  };
  return { ...value, trace_sha256: traceSha256(value) };
}
const adapter: HarnessAdapter = {
  name: "fake", preferStructured: true, available: async () => true, version: async () => "1.0.4",
  run: async () => { throw new Error("structured only"); },
  runStructured: async () => ({ transcript: ">>> USER:\nRead all.\n\n<<< ASSISTANT:\nAll are read.\n", traces: [trace()] }),
  judge: async () => JSON.stringify({ votes: [{ criterion: 1, vote: "PASS", reason: "supported" }], verdict: "PASS", reason: "supported" }),
};

test("regate, grade and the review page say beside a PASS that the judge saw only a part", async () => {
  const dir = mkdtempSync(join(tmpdir(), "judged-in-part-")); dirs.push(dir);
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nRead the files.");
  const specPath = join(dir, "tests", "specification.yaml");
  const needs = (tool: string) => {
    writeFileSync(specPath, JSON.stringify({ skill: "demo", judge_persona: "judge", ship_bar: { total: 1, min_pass: 1 }, scenarios: [
      { id: "R1", title: "Read all", turns: ["Read all."], checklist: ["Reads all."], assert: { trace: { require_calls: [{ tool }] } } }] }));
    return loadSpec(specPath);
  };
  const { runDir } = await runSkillModel({ spec: needs("absent"), skillDir: dir, specPath, adapter, model: subject, modelToken: "fixture:subject", judge, mode: "force", timestamp: "2026-10-15T00:00:00.000Z" });
  expect(collectReport(dir).columns[0].cells.R1).not.toHaveProperty("judged_in_part");
  needs("read");
  const lines: string[] = [], said = /the judge saw only a part\. Only the first 1000 of 1040 tool calls are listed/;
  vi.spyOn(console, "log").mockImplementation(line => { lines.push(String(line)); });
  await cmdRegate({ _: [runDir], flags: {}, multi: {} }, adapter);
  expect(lines.splice(0).join("\n")).toMatch(said);
  await cmdGrade({ _: [runDir], flags: {}, multi: {} }, adapter);
  const graded = lines.splice(0).join("\n");
  expect(graded).toMatch(/R1 → PASS/);
  expect(graded).toMatch(said);
  expect(collectReport(dir).columns[0].cells.R1.judged_in_part).toMatch(said);
});
