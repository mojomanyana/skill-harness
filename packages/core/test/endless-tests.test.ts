import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runSkillModel } from "../src/run.js";
import { regradeRun } from "../src/regrade.js";
import { loadSpec } from "../src/spec.js";
import { diffPath, transcriptPath } from "../src/results.js";
import type { HarnessAdapter } from "../src/adapters/types.js";

// How long tests may take is read when the module loads.
vi.hoisted(() => { process.env.SKILL_HARNESS_VITEST_TIMEOUT_MS = "2000"; });

/**
 * A model can write code whose tests hang or print without end, or a change that is
 * larger than anything that can be graded. The answers are paid for by then: only
 * the verdict of this one case may be lost, never its answer and never another case.
 */
const root = mkdtempSync(join(tmpdir(), "sh-endless-"));
const PATH = process.env.PATH;
const PROGRAM = join(root, "bin", process.platform === "win32" ? "npx.js" : "npx");

beforeAll(() => {
  mkdirSync(join(root, "bin"));
  process.env.PATH = join(root, "bin") + delimiter + PATH;
  // Like the file that comes with Node: between the harness and the tests stands cmd.exe.
  if (process.platform === "win32") writeFileSync(join(root, "bin", "npx.cmd"), `@ECHO OFF\r\nSET "NPX_CLI_JS=%~dp0\\npx.js"\r\n"${process.execPath}" "%NPX_CLI_JS%" %*\r\n`);
});
afterAll(() => {
  process.env.PATH = PATH;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Runs three cases; the tests of the second one are the given program, and `edit` is what the model changes. */
async function run(program: string, edit = "changed\n") {
  writeFileSync(PROGRAM, `#!${process.execPath}\n${program}`);
  chmodSync(PROGRAM, 0o755);
  const dir = mkdtempSync(join(root, "skill-"));
  mkdirSync(join(dir, "tests", "fix"), { recursive: true });
  writeFileSync(join(dir, "tests", "fix", "a.txt"), "before\n");
  writeFileSync(join(dir, "tests", "post.test.ts"), "");
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: d\n---\n\nWrite code.\n");
  const scenario = (id: string, extra = {}) => ({ id, title: id, mode: "seeded", fixture: "fix", turns: ["Do it."], checklist: ["did it"], ...extra });
  const specPath = join(dir, "tests", "specification.yaml");
  writeFileSync(specPath, JSON.stringify({ skill: "demo", judge_persona: "strict", ship_bar: { total: 3, min_pass: 1 },
    scenarios: [scenario("A1"), scenario("A2", { assert: { vitest: true, post_test: "post.test.ts" } }), scenario("A3")] }));
  let asked = 0;
  const judged: string[] = [];
  const adapter: HarnessAdapter = {
    name: "pi", available: async () => true,
    run: async (req) => {
      writeFileSync(join(req.cwd, "a.txt"), ++asked === 2 ? edit : "small\n");
      return `>>> USER:\nDo it.\n\n<<< ASSISTANT:\nAnswer number ${asked}.\n`;
    },
    judge: async (req) => { judged.push(req.prompt); return JSON.stringify({ votes: [{ criterion: 1, vote: "PASS", reason: "ok" }], verdict: "PASS", reason: "ok" }); },
  };
  const spec = loadSpec(specPath), judge = { provider: "local", model: "j" };
  const { runDir, results } = await runSkillModel({
    spec, skillDir: dir, specPath, adapter, mode: "force",
    model: { provider: "fireworks", model: "x" }, modelToken: "fireworks:x", judge, timestamp: "2026-01-01T00:00:00.000Z",
  });
  const [a1, a2, a3] = results.scenarios;
  expect([a1.judge_verdict, a3.judge_verdict]).toEqual(["PASS", "PASS"]);
  expect(asked).toBe(3); // nobody pays for the same answer twice
  const transcript = readFileSync(transcriptPath(runDir, "A2", "force"), "utf8");
  expect(transcript).toContain("Answer number 2.");
  // A later `grade` asks a judge that says yes to everything, but only about cases whose checks passed.
  const asks = judged.length;
  const again = (await regradeRun({ runDir, spec, adapter, judge, specDir: join(dir, "tests") })).scenarios[1];
  expect(again.judge_verdict).toBe(a2.judge_verdict);
  expect(judged.length - asks).toBe(a2.judge_verdict === "PASS" ? 3 : 2);
  return { a2, again, transcript, judged, diff: diffPath(runDir, "A2", "force") };
}

const ROW = "row é 日 😀";

describe("what follows a paid answer", () => {
  it("tests that hang cost one verdict, and nothing of them goes on running", async () => {
    const pid = join(root, "pid");
    const { a2, transcript, diff } = await run(`require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid));
      console.log("started"); setInterval(() => {}, 1000);`);
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow(/ESRCH/);
    expect(a2.judge_verdict).toBe("ERROR");
    expect(a2.judge_reason).toMatch(/ timed out after 2000ms/);
    expect(transcript).toContain("started");
    expect(readFileSync(diff, "utf8")).toContain("+changed");
  }, 30_000);

  it("tests that fail stay a failure when the run is graded again", async () => {
    const { a2, again } = await run(`console.log("  vitest run: PASS\\n Tests  1 failed (1)"); process.exit(1);`);
    expect(a2).toMatchObject({ judge_verdict: "FAIL", judge_reason: "vitest failed (exit 1)" });
    expect(again.judge_reason).toBe("vitest run: FAIL (exit 1)");
  }, 30_000);

  it("tests that print without end cost one verdict, and both ends of their output are kept", async () => {
    const { a2, transcript, diff } = await run(`const rows = ${JSON.stringify(ROW + "\n")}.repeat(100_000);
      const go = () => { while (process.stdout.write(rows)); process.stdout.once("drain", go); };
      process.stdout.on("error", () => process.exit(1)); console.log("started"); go();`);
    expect(a2.judge_verdict).toBe("ERROR");
    expect(a2.judge_reason).toMatch(/ timed out after 2000ms/);
    expect(transcript).toMatch(/started\n[\s\S]+\[… \d{7,} bytes of the test output left out …\]\n[\s\S]+row é/);
    expect(transcript).not.toContain("�");
    expect(transcript.length).toBeLessThan(25_000_000);
    expect(readFileSync(diff, "utf8")).toContain("+changed");
  }, 30_000);

  it("tests that print empty lines without end hold nothing up", async () => {
    const { a2 } = await run(`const go = () => { while (process.stdout.write("\\n".repeat(65_536))); process.stdout.once("drain", go); };
      process.stdout.on("error", () => process.exit(1)); go();`);
    expect(a2.judge_verdict).toBe("ERROR");
  }, 30_000);

  it("very noisy tests are judged from both ends of their output, and the result says so", async () => {
    const { a2, transcript, judged } = await run(`process.stdout.write(process.argv[4] + " begins\\n" + ${JSON.stringify(ROW + "\n")}.repeat(100_000) + " Tests  1 passed (1)\\n");`);
    expect(a2.judge_verdict).toBe("PASS");
    expect(transcript.split(ROW)).toHaveLength(200_001); // the saved transcript has all of it
    const prompt = judged[1];
    expect(prompt.length).toBeLessThan(420_000);
    for (const seen of ["  vitest run: PASS", "undefined begins", '  post_test "post.test.ts": PASS', "skill-harness.post begins", "+changed"]) expect(prompt).toContain(seen);
    expect(prompt.match(/Tests {2}1 passed \(1\)/g)).toHaveLength(2);
    const left = expect.stringMatching(/^\d{7} characters in the middle of the test output were left out\. The saved transcript has them\.$/);
    expect(a2.rep_judgments![0].judgments[0].input!.not_shown).toEqual([left, left]);
  }, 30_000);

  it("a change that is too large to be graded costs one verdict, and the reason names its size", async () => {
    const { a2, again, transcript, diff } = await run("", "installed package\n".repeat(4_000_000));
    expect(a2.judge_verdict).toBe("ERROR");
    expect(a2.judge_reason).toMatch(/^staged diff could not be captured — it has 7\d{7} bytes, and at most 67108864 can be graded.*\.gitignore/);
    expect(again.judge_reason).toBe(`staged diff: ERROR (${a2.judge_reason})`);
    expect(transcript).toMatch(/=== STAGED DIFF ===\n {2}\(not captured/);
    expect(existsSync(diff)).toBe(false); // a part must not look like the whole
  }, 60_000);
});
