import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harvestExercise, readHarvestExercise, isPracticePrompt, harvestGuidance } from "../src/harvest.js";
import { lintSkill } from "../src/lint.js";

const ids = ["repeat-without-evidence", "unresolved-review", "change-of-scope", "failed-verification", "takeover-resume"];
let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync.native(tmpdir()), "exercise-")); });
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

describe("fictional exercises", () => {
  it.each(ids)("creates one inert case for %s and reuses only identical bytes", id => {
    const first = harvestExercise(id, root);
    expect(first.reused).toBe(false);
    const scenario = readHarvestExercise(id, first.specPath);
    expect(scenario.id).toBe(id);
    expect(scenario.turns).toHaveLength(1);
    expect(isPracticePrompt("  " + scenario.turns[0].toUpperCase())).toBe(true);
    expect(isPracticePrompt("A genuinely different task")).toBe(false);
    expect(harvestGuidance(id)?.change).toBe(scenario.checklist?.[0]);
    expect(scenario.critical).toBe(true);
    expect(scenario.checklist?.length).toBeGreaterThan(0);
    expect(readdirSync(join(root, id))).toEqual(["tests"]);
    expect(readdirSync(join(root, id, "tests"))).toEqual(["specification.yaml"]);
    expect(lintSkill(join(root, id)).filter(f => f.severity !== "info")).toEqual([]);
    const spec = readFileSync(first.specPath, "utf8");
    expect(spec).not.toContain(root);
    expect(harvestExercise(id, root)).toEqual({ ...first, reused: true });
    writeFileSync(first.specPath, spec.replace("Synthetic", "Tampering"));
    expect(() => readHarvestExercise(id, first.specPath)).toThrow();
    expect(() => harvestExercise(id, root)).toThrow();
    expect(readFileSync(first.specPath, "utf8")).toContain("Tampering");
  });

  it("rejects file selectors and old structured inputs without inspecting or storing their contents", () => {
    let read = false;
    const prior = { get prompt() { read = true; return "private"; } };
    for (const input of ["session.jsonl", "private task", "../other", "", "__proto__", "toString", prior, [ids[0]], null]) {
      expect(() => harvestExercise(input as string, root)).toThrow("supported synthetic exercise");
    }
    expect(() => Reflect.apply(harvestExercise, null, [ids[0], root, prior])).toThrow();
    expect(read).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it("leaves existing exercises and incomplete folders untouched", () => {
    const id = ids[0], name = join(root, id);
    mkdirSync(name);
    expect(() => harvestExercise(id, root)).toThrow();
    expect(readdirSync(name)).toEqual([]);
    const { specPath } = harvestExercise(ids[1], root);
    const other = join(root, "alias");
    linkSync(specPath, other);
    expect(() => harvestExercise(ids[1], root)).toThrow();
    unlinkSync(other);
    expect(() => readHarvestExercise(id, specPath)).toThrow();
  });

  it("refuses redirected exercise directories before creating any descendants", () => {
    const target = join(root, "elsewhere"), other = join(root, "alias");
    mkdirSync(target);
    symlinkSync(target, other, process.platform === "win32" ? "junction" : "dir");
    expect(() => harvestExercise(ids[0], join(other, "child"))).toThrow();
    expect(existsSync(join(target, "child"))).toBe(false);
    symlinkSync(target, join(root, ids[0]), process.platform === "win32" ? "junction" : "dir");
    expect(() => harvestExercise(ids[0], root)).toThrow();
    expect(readdirSync(target)).toEqual([]);
  });
});
