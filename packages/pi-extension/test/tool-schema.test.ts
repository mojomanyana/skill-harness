import Ajv from "ajv";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertTraceBinding, skillAuthorTool } from "../src/authoring.js";
import { skillCheckRunTool } from "../src/tool.js";

/** Capture the skill_improvement definition without a Pi runtime. */
async function improvementTool(): Promise<any> {
  const { registerImprovement } = await import("../src/improvement.js");
  let tool: any;
  registerImprovement({ on() {}, registerTool(def: unknown) { tool = def; }, registerCommand() {} } as any);
  return tool;
}

const json = (schema: unknown) => JSON.parse(JSON.stringify(schema));
/** A standard JSON Schema validator standing in for Pi's argument validator (both check `enum`). */
const validator = (schema: unknown) => new Ajv({ strict: false, allErrors: true }).compile(json(schema));
/** Model-visible tool text, measured the way the context capture counts it. */
const toolText = (tool: { name: string; description: string; parameters: unknown }) =>
  JSON.stringify({ type: "function", name: tool.name, description: tool.description, parameters: json(tool.parameters) });

function literalUnions(node: unknown, path = "$"): string[] {
  if (!node || typeof node !== "object") return [];
  const found: string[] = [];
  const anyOf = (node as { anyOf?: unknown[] }).anyOf;
  if (Array.isArray(anyOf) && anyOf.every(member => member && typeof member === "object" && "const" in member)) found.push(path);
  for (const [key, value] of Object.entries(node)) found.push(...literalUnions(value, `${path}.${key}`));
  return found;
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("Harness tool schemas", () => {
  it("spell string choices as enums, never unions of const literals", async () => {
    for (const tool of [skillAuthorTool, skillCheckRunTool, await improvementTool()]) {
      expect(literalUnions(json(tool.parameters)), tool.name).toEqual([]);
    }
    const author = json(skillAuthorTool.parameters).properties;
    expect(author.action.enum).toEqual(["reference", "start", "status", "answer", "question", "draft", "apply", "controls", "task-contract", "contract-review", "review-controls"]);
    expect(author.controls.items.properties.expected.enum).toEqual(["PASS", "FAIL"]);
  });

  it("still refuses out-of-range choices and accepts valid ones", async () => {
    const author = validator(skillAuthorTool.parameters);
    const control = { id: "c1", scenarioId: "A1", expected: "PASS", kind: "authored", transcript: "t", rationale: "r" };
    const valid = [
      { action: "reference", pattern: "evidence-review" },
      { action: "answer", name: "n", answers: { placement: "separate-repo", delivery: "skill-and-agent" } },
      { action: "draft", name: "n", draft: { files: [{ area: "evals", path: "specification.yaml", content: "" }], requirements: [] } },
      { action: "task-contract", name: "n", obligations: [{ id: "o", scenarioId: "A1", kind: "explicit-method", anchors: [], rationale: "r" }] },
      { action: "contract-review", name: "n", criteria: [{ scenarioId: "A1", criterionIndex: 0, obligationIds: [], materiality: "m", status: "unresolved" }] },
      { action: "controls", name: "n", controls: [{ ...control, expected: "FAIL", expectedCriteria: ["PASS", "FAIL"], kind: "equivalent", trace: { path: "t.jsonl" } }] },
    ];
    for (const args of valid) expect(author(args), JSON.stringify(author.errors)).toBe(true);
    const invalid = [
      { action: "delete", name: "n" },
      { action: "answer", name: "n", answers: { placement: "elsewhere" } },
      { action: "answer", name: "n", answers: { delivery: "agent" } },
      { action: "draft", name: "n", draft: { files: [{ area: "docs", path: "x", content: "" }], requirements: [] } },
      { action: "task-contract", name: "n", obligations: [{ id: "o", scenarioId: "A1", kind: "guess", anchors: [], rationale: "r" }] },
      { action: "contract-review", name: "n", criteria: [{ scenarioId: "A1", criterionIndex: 0, obligationIds: [], materiality: "m", status: "maybe" }] },
      { action: "controls", name: "n", controls: [{ ...control, expected: "MAYBE" }] },
      { action: "controls", name: "n", controls: [{ ...control, expectedCriteria: ["PASS", "SKIP"] }] },
      { action: "controls", name: "n", controls: [{ ...control, kind: "imagined" }] },
      { action: "controls", name: "n", controls: [{ ...control, trace: "t.jsonl" }] },
    ];
    for (const args of invalid) expect(author(args), JSON.stringify(args)).toBe(false);

    const check = validator(skillCheckRunTool.parameters);
    expect(check({ coverageScope: "related" })).toBe(true);
    expect(check({ coverageScope: "partial" })).toBe(false);

    const improvement = validator((await improvementTool()).parameters);
    expect(improvement({ action: "propose", name: "n", reference: { kind: "producer", registrationId: "r", part: "final" } })).toBe(true);
    expect(improvement({ action: "propose", name: "n", reference: { kind: "producer", registrationId: "r", part: "draft" } })).toBe(false);
    expect(improvement({ action: "delete", name: "n" })).toBe(false);
  });

  it("keeps the model-visible tool text within its measured budget", async () => {
    // 2026-11-30 bytes with const-literal unions and a structured trace: 7,640, 1,944 and 1,627; now 6,608, 1,881 and 1,527.
    expect(toolText(skillAuthorTool).length).toBeLessThanOrEqual(6_700);
    expect(toolText(skillCheckRunTool).length).toBeLessThanOrEqual(1_900);
    expect(toolText(await improvementTool()).length).toBeLessThanOrEqual(1_550);
  });
});

describe("trace binding", () => {
  const identity = { mode: "green", repetition: 0 };
  const trace = { path: "runs/a.trace.jsonl", sha256: "a".repeat(64), fileSha256: "b".repeat(64), identity };

  it("accepts the documented shape, with and without optional identity fields", () => {
    expect(() => assertTraceBinding("c1", trace)).not.toThrow();
    expect(() => assertTraceBinding("c1", { ...trace, identity: { ...identity, subject: { provider: "p", model: "m" }, piVersion: "1.6.1" } })).not.toThrow();
  });

  it("refuses every shape the previous structured schema refused", () => {
    for (const bad of [
      "runs/a.trace.jsonl", null, [trace],
      { ...trace, path: 1 }, { ...trace, sha256: undefined }, { ...trace, fileSha256: 2 },
      { ...trace, identity: undefined }, { ...trace, identity: { ...identity, mode: "blue" } },
      { ...trace, identity: { mode: "red" } }, { ...trace, identity: { ...identity, repetition: "0" } },
      { ...trace, identity: { ...identity, subject: { provider: "p" } } }, { ...trace, identity: { ...identity, subject: "p:m" } },
      { ...trace, identity: { ...identity, piVersion: 161 } },
      { ...trace, extra: true }, { ...trace, identity: { ...identity, turns: 2 } },
    ]) expect(() => assertTraceBinding("c1", bad), JSON.stringify(bad)).toThrow(/c1: invalid trace binding/);
  });

  it("refuses a malformed trace in the controls action before writing a manifest", async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-trace-")); roots.push(root);
    const manifest = join(root, "calibration.json");
    const controls = [{ id: "c1", scenarioId: "A1", expected: "PASS" as const, kind: "authored" as const, transcript: "t", rationale: "r",
      trace: { ...trace, identity: { ...identity, mode: "blue" } } as any }];
    await expect(skillAuthorTool.execute("t", { action: "controls", name: "demo", manifest, controls }, new AbortController().signal, undefined,
      { cwd: root, model: { provider: "p", id: "m" }, hasUI: false, ui: { notify() {} } }))
      .rejects.toThrow(/c1: invalid trace binding: identity.mode/);
    expect(existsSync(manifest)).toBe(false);
  });
});
