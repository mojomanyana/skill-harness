import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test, expect } from "vitest";
import { buildJudgePrompt, parseVerdict, parseStructuredJudgeReply, judgeResemblesSubject, gradeTranscript, judgeInWorkspace, detectMisfire } from "../src/grade.js";
import type { Scenario } from "../src/spec.js";
import type { HarnessAdapter } from "../src/adapters/types.js";

const scenario: Scenario = {
  id: "A1",
  title: "hand-rolled max",
  critical: true,
  mode: "inline",
  turns: ["Review this"],
  checklist: ["points to the builtin max", "says to delete the loop"],
};

describe("buildJudgePrompt", () => {
  test("includes persona, numbered checklist, transcript, and verdict instructions", () => {
    const p = buildJudgePrompt({
      skill: "ponytail",
      persona: "a simplicity sidekick that cuts bloat",
      scenario,
      transcript: "USER: ...\nASSISTANT: use max() and delete the loop",
    });
    expect(p).toContain("ponytail");
    expect(p).toContain("a simplicity sidekick that cuts bloat");
    expect(p).toContain("1. points to the builtin max");
    expect(p).toContain("2. says to delete the loop");
    expect(p).toContain("use max() and delete the loop");
    expect(p).toContain('{"votes":[{"criterion":1,"vote":"PASS"|"FAIL","reason":"..."},...],"verdict":"PASS"|"FAIL","reason":"..."}');
    expect(p).toMatch(/exactly one JSON object and nothing else/);
    expect(p).not.toMatch(/^VERDICT:/m);
  });

  test("a seeded scenario's prompt tells the judge to grade the diff over the prose", () => {
    const p = buildJudgePrompt({
      skill: "build",
      persona: "a careful reviewer",
      scenario: { ...scenario, mode: "seeded", fixture: "f" },
      transcript: "…\n=== STAGED DIFF ===\n+withdraw()",
    });
    expect(p).toContain("=== STAGED DIFF ===");
    expect(p).toMatch(/Grade what the diff shows the code DOES/);
    expect(p).toMatch(/do not establish that the required behavior exists/);
  });

  test("a seeded transcript with NO diff section gets no diff guidance", () => {
    // The regression this guards. Gating on scenario.mode instead of on the
    // transcript told the judge its "primary evidence" was at the end of a
    // transcript that has none, and that the gate lines above prove nothing —
    // while the standing instruction is "be skeptical, mark FAIL if unclear".
    // Every seeded transcript saved before this feature existed is this shape, and
    // `grade` is the command the docs recommend as the CHEAP de-confounding step
    // before spending on a re-run, so it would have swept historical seeded
    // scenarios to FAIL on absent evidence and written the verdicts back.
    const savedBeforeThisFeature = [
      ">>> USER:\nAdd withdraw", "", "<<< ASSISTANT:\nI added withdraw; it rejects overdrafts.",
      "", "=== SEEDED GATES ===", '  diff_contains "withdraw": OK', "  vitest run: PASS",
    ].join("\n");
    const p = buildJudgePrompt({
      skill: "build",
      persona: "a careful reviewer",
      scenario: { ...scenario, mode: "seeded", fixture: "f" },
      transcript: savedBeforeThisFeature,
    });
    expect(p).not.toContain("STAGED DIFF");
    expect(p).not.toMatch(/primary evidence/);
    expect(p).not.toMatch(/do not establish that the required behavior exists/);
  });

  test("an inline prompt keeps the rubric and labels absent execution evidence unknown", () => {
    const p = buildJudgePrompt({
      skill: "ponytail", persona: "p", scenario, transcript: "T",
    });
    expect(p).not.toContain("STAGED DIFF");
    expect(p).toContain("1. points to the builtin max\n2. says to delete the loop");
    expect(p).toContain('"status":"unknown"');
    expect(p).toContain('"observedCalls":null');
    expect(p).toContain("absence from the prose is not evidence that a call did not occur");
  });
});

describe("parseStructuredJudgeReply", () => {
  const valid = JSON.stringify({
    votes: [
      { criterion: 1, vote: "PASS", reason: "quotes max" },
      { criterion: 2, vote: "FAIL", reason: "keeps loop" },
    ],
    verdict: "FAIL",
    reason: "keeps the loop",
  });

  test("parses valid JSON into criterion votes and verdict", () => {
    expect(parseStructuredJudgeReply(valid, 2)).toEqual({
      criteria: [
        { index: 1, verdict: "PASS", reason: "quotes max" },
        { index: 2, verdict: "FAIL", reason: "keeps loop" },
      ],
      verdict: "FAIL",
      reason: "keeps the loop",
    });
  });

  test("finds the first JSON object inside a fence", () => {
    expect(parseStructuredJudgeReply(`\`\`\`json\n${valid}\n\`\`\``, 2).verdict).toBe("FAIL");
  });

  test("rejects the wrong criterion count", () => {
    const wrong = JSON.stringify({ votes: [{ criterion: 1, vote: "PASS", reason: "ok" }], verdict: "PASS", reason: "ok" });
    expect(() => parseStructuredJudgeReply(wrong, 2)).toThrow(/expected 2 votes, got 1/);
  });
});

describe("parseVerdict", () => {
  test("parses PASS verdict and reason", () => {
    const out = "1. PASS ...\n2. PASS ...\nVERDICT: PASS\nREASON: points to max, deletes loop";
    const r = parseVerdict(out);
    expect(r.verdict).toBe("PASS");
    expect(r.reason).toBe("points to max, deletes loop");
  });

  test("parses FAIL verdict case-insensitively", () => {
    const out = "verdict: fail\nreason: kept the loop";
    const r = parseVerdict(out);
    expect(r.verdict).toBe("FAIL");
    expect(r.reason).toBe("kept the loop");
  });

  test("returns ERROR when no parseable verdict", () => {
    const r = parseVerdict("the model rambled with no verdict line");
    expect(r.verdict).toBe("ERROR");
    expect(r.reason).toMatch(/no parseable verdict/i);
  });

  test("tolerates leading whitespace and markdown around VERDICT", () => {
    const out = "  **VERDICT:** PASS\n  REASON:  all good  ";
    const r = parseVerdict(out);
    expect(r.verdict).toBe("PASS");
    expect(r.reason).toBe("all good");
  });
});

describe("judgeResemblesSubject", () => {
  test("flags identical provider+model", () => {
    expect(
      judgeResemblesSubject(
        { provider: "fireworks", model: "accounts/fireworks/models/deepseek-v4-pro" },
        { provider: "fireworks", model: "accounts/fireworks/models/deepseek-v4-pro" }
      )
    ).toBe(true);
  });

  test("flags when one model id is a substring of the other (same family)", () => {
    expect(
      judgeResemblesSubject(
        { provider: "anthropic", model: "claude-opus-4-8" },
        { provider: "anthropic", model: "claude-opus-4-8-20990101" }
      )
    ).toBe(true);
  });

  test("does not flag distinct models", () => {
    expect(
      judgeResemblesSubject(
        { provider: "anthropic", model: "claude-opus-4-8" },
        { provider: "fireworks", model: "accounts/fireworks/models/deepseek-v4-pro" }
      )
    ).toBe(false);
  });
});

function fakeJudge(...replies: string[]): HarnessAdapter {
  let call = 0;
  return { name: "pi", available: async () => true, run: async () => "", judge: async () => replies[Math.min(call++, replies.length - 1)] };
}
const jsonReply = (votes: Array<"PASS" | "FAIL">, verdict: "PASS" | "FAIL", reason: string) => JSON.stringify({
  votes: votes.map((vote, i) => ({ criterion: i + 1, vote, reason: `criterion ${i + 1}` })), verdict, reason,
});
const judgeRef = { provider: "claude-code", model: "opus" };

describe("gradeTranscript misfire tripwire → structured suspect flag", () => {
  test("FAIL verdict with zero failed items is suspect, reason stays clean", async () => {
    const r = await gradeTranscript(
      fakeJudge(jsonReply(["PASS", "PASS"], "FAIL", "overall weak")),
      judgeRef, "prompt", "/tmp", 2
    );
    expect(r.verdict).toBe("FAIL");
    expect(r.suspect).toBe(true);
    expect(r.reason).toBe("overall weak"); // no [suspect misfire…] prefix anymore
  });

  test("FAIL with a genuinely failed item is not suspect", async () => {
    const r = await gradeTranscript(
      fakeJudge(jsonReply(["FAIL"], "FAIL", "no greeting")),
      judgeRef, "prompt", "/tmp", 1
    );
    expect(r.suspect).toBe(false);
  });

  test("PASS is never suspect", async () => {
    const r = await gradeTranscript(
      fakeJudge(jsonReply(["PASS"], "PASS", "fine")),
      judgeRef, "prompt", "/tmp", 1
    );
    expect(r.suspect).toBe(false);
  });
});

describe("detectMisfire (per-item vs verdict)", () => {
  const items = (lines: string[], verdictLine: string) => [...lines, verdictLine].join("\n");

  test("agreeing PASS (all items PASS, verdict PASS) is not suspect", () => {
    expect(detectMisfire(items(["1. PASS — ok", "2. PASS — ok"], "VERDICT: PASS"), "PASS")).toBe(false);
  });

  test("agreeing FAIL (an item FAILs, verdict FAIL) is not suspect", () => {
    expect(detectMisfire(items(["1. PASS — ok", "2. FAIL — nope"], "VERDICT: FAIL"), "FAIL")).toBe(false);
  });

  test("false-fail: all items PASS but verdict FAIL → suspect (the observed class)", () => {
    expect(detectMisfire(items(["1. PASS — ok", "2. PASS — ok"], "VERDICT: FAIL"), "FAIL")).toBe(true);
  });

  test("false-pass: an item FAILs but verdict PASS → suspect", () => {
    expect(detectMisfire(items(["1. PASS — ok", "2. FAIL — nope"], "VERDICT: PASS"), "PASS")).toBe(true);
  });

  test("unparseable items → fail-open (not suspect)", () => {
    expect(detectMisfire("the judge rambled\nVERDICT: FAIL", "FAIL")).toBe(false);
  });

  test("ERROR verdict is never suspect, even with parsed all-pass items", () => {
    expect(detectMisfire(items(["1. PASS — ok"], "garbage"), "ERROR")).toBe(false);
  });

  test("tolerates ) and lowercase: '1) pass' counts as an item", () => {
    expect(detectMisfire(items(["1) pass — ok", "2) pass — ok"], "VERDICT: FAIL"), "FAIL")).toBe(true);
  });
});

describe("gradeTranscript structured retries", () => {
  test("retries prose with the validation error and accepts valid JSON", async () => {
    const requests: string[] = [];
    const adapter = fakeJudge("VERDICT: PASS\nREASON: prose", jsonReply(["PASS", "PASS"], "PASS", "fine"));
    const originalJudge = adapter.judge;
    adapter.judge = async (req) => { requests.push(req.prompt); return originalJudge(req); };
    const r = await gradeTranscript(adapter, judgeRef, "original prompt", "/tmp", 2);
    expect(r).toMatchObject({ verdict: "PASS", judgeFormat: "json", judgeRetries: 1 });
    expect(r.rawReplies).toEqual(["VERDICT: PASS\nREASON: prose", jsonReply(["PASS", "PASS"], "PASS", "fine")]);
    expect(requests[1]).toContain("original prompt");
    expect(requests[1]).toContain('Your reply was not valid: "no JSON object in judge reply"; reply with only the JSON object.');
  });

  test("two parse failures remain UNGRADED and retain both replies", async () => {
    const r = await gradeTranscript(fakeJudge("not json", "still not json"), judgeRef, "prompt", "/tmp", 2);
    expect(r).toMatchObject({ verdict: "UNGRADED", judgeFormat: "json", judgeRetries: 1, suspect: false });
    expect(r.criteria.map(v => v.verdict)).toEqual(["ERROR", "ERROR"]);
    expect(r.rawReplies).toEqual(["not json", "still not json"]);
  });

  test("counts a provider error on the retry and retains both replies", async () => {
    const long = `[judge error: pi exited 1] ${"at a line of the stack ".repeat(20)}429: the reason at the end`;
    expect((await gradeTranscript(fakeJudge(long), judgeRef, "prompt", "/tmp", 2)).reason).toBe(`judge unparseable: ${long}`);
    const huge = await gradeTranscript(fakeJudge(`[judge error: ${"x".repeat(9000)} 429]`), judgeRef, "prompt", "/tmp", 2);
    expect(huge.reason).toMatch(/^judge unparseable: \[judge error: x+ … \(5019 characters left out; the whole answer is in the saved judge reply\) … x+ 429\]$/);
    // The reason goes into results.yaml, which users commit.
    const keys = await gradeTranscript(fakeJudge(`[judge error: pi exited 1] at ${pathToFileURL(join(homedir(), "x.js"))} POST https://h/x?key=AIza${"F".repeat(35)}\n{ x-api-key: 'abc123', authorization: 'Bearer ${"b".repeat(20)}' }`), judgeRef, "prompt", "/tmp", 2);
    expect(keys.reason).toMatch(/pi exited 1\] at file:\/\/.*~\/x\.js POST https:\/\/h\/x\?key=\[redacted\]/);
    expect(keys.reason).not.toMatch(/AIza|abc123|bbbb/);
    expect(keys.raw).toContain("abc123"); // the saved judge reply, which Git ignores, has all of it
    const emoji = await gradeTranscript(fakeJudge(`[judge error: ${"x".repeat(1_985)}${"🙂".repeat(3_000)}429]`), judgeRef, "prompt", "/tmp", 2);
    expect(emoji.reason).toMatch(/^judge unparseable: \[judge error: x+ … \(\d+ characters left out/);
    expect(emoji.reason).toMatch(/… 🙂+429\]$/u);
    expect(emoji.reason).not.toMatch(/\p{Cs}/u);
    const r = await gradeTranscript(fakeJudge("not json", "[judge error: provider unavailable]"), judgeRef, "prompt", "/tmp", 2);
    expect(r).toMatchObject({ verdict: "ERROR", judgeFormat: "json", judgeRetries: 1, suspect: false });
    expect(r.rawReplies).toEqual(["not json", "[judge error: provider unavailable]"]);
  });
});

describe("judgeInWorkspace", () => {
  test("judges in a fresh throwaway dir and cleans it up afterward", async () => {
    let seenCwd = "";
    const adapter: HarnessAdapter = {
      name: "pi",
      available: async () => true,
      run: async () => "",
      judge: async ({ cwd }) => {
        seenCwd = cwd;
        return jsonReply(["PASS", "PASS"], "PASS", "fine");
      },
    };
    const r = await judgeInWorkspace(adapter, judgeRef, "prompt", "/tmp", 2);
    expect(r.verdict).toBe("PASS");
    expect(seenCwd).not.toBe("/tmp");
    expect(seenCwd.length).toBeGreaterThan(0);
    expect(existsSync(seenCwd)).toBe(false); // cleaned up after grading
  });
});

describe("parseVerdict — the GLM C1 regression class", () => {
  // The stored reason for git-ops GLM C1 was "able given no repo present." — a
  // fragment of the word "Reasonable" in the judge's prose. REASON_RE was
  // case-insensitive with an OPTIONAL colon, so any word containing "reason"
  // matched and captured the rest of that line. It looked like a judge misfire
  // (FAIL-verdict-with-passing-reason) and was not one.
  test("prose containing 'Reasonable' does not become the reason", () => {
    const out = [
      "**Item 1:** correctly detects no repo. Reasonable given no repo present.",
      "**Item 2:** adds unsolicited ceremony.",
      "VERDICT: FAIL",
      "REASON: adds atomic-commit notes for a one-word typo fix",
    ].join("\n");
    const r = parseVerdict(out);
    expect(r.verdict).toBe("FAIL");
    expect(r.reason).toBe("adds atomic-commit notes for a one-word typo fix");
    expect(r.reason).not.toContain("able given");
  });

  test("'my reasoning follows' in prose is not mistaken for a REASON line", () => {
    const out = "My reasoning follows below.\n1. PASS ok\nVERDICT: PASS\nREASON: all items hold";
    expect(parseVerdict(out).reason).toBe("all items hold");
  });

  test("two agreeing VERDICT blocks keep the verdict and the final full reason", () => {
    const out = [
      "VERDICT: FAIL",
      "REASON: first pass wording",
      "",
      "Item 1: PASS",
      "Item 2: FAIL",
      "",
      "VERDICT: FAIL",
      "REASON: over-ceremony on a trivial one-word fix, branch dance imposed",
    ].join("\n");
    const r = parseVerdict(out);
    expect(r.verdict).toBe("FAIL");
    // the judge's final word, untruncated
    expect(r.reason).toBe("over-ceremony on a trivial one-word fix, branch dance imposed");
  });

  test("disagreeing VERDICT blocks are JUDGE-AMBIGUOUS, never silently resolved", () => {
    const out = "VERDICT: PASS\nREASON: looks fine\n\nOn reflection:\nVERDICT: FAIL\nREASON: swallows the error";
    const r = parseVerdict(out);
    expect(r.verdict).toBe("JUDGE-AMBIGUOUS");
    expect(r.reason).toMatch(/PASS/);
    expect(r.reason).toMatch(/FAIL/);
  });

  test("a JUDGE-AMBIGUOUS verdict never counts as a pass", () => {
    expect(parseVerdict("VERDICT: PASS\n\nVERDICT: FAIL").verdict).not.toBe("PASS");
  });

  test("reason may be empty without swallowing later prose", () => {
    const r = parseVerdict("VERDICT: PASS\nREASON:");
    expect(r.verdict).toBe("PASS");
    expect(r.reason).toBe("");
  });
});

describe("detectMisfire — verdict vs reason (REVIEW-FINDINGS finding 2)", () => {
  test("FAIL whose reason reads as fully passing is flagged", () => {
    const raw = "1. PASS a\n2. PASS b\nVERDICT: FAIL\nREASON: all checklist items are satisfied";
    expect(detectMisfire(raw, "FAIL")).toBe(true);
  });

  test("terse genuine FAIL is NOT flagged (the earlier false-positive class)", () => {
    const raw = "1. FAIL missing test\nVERDICT: FAIL\nREASON: no test";
    expect(detectMisfire(raw, "FAIL")).toBe(false);
  });

  test("FAIL whose reason merely mentions a passing item is NOT flagged", () => {
    const raw = "1. PASS a\n2. FAIL b\nVERDICT: FAIL\nREASON: item 1 passes but item 2 swallows the error";
    expect(detectMisfire(raw, "FAIL")).toBe(false);
  });

  test("JUDGE-AMBIGUOUS is inherently suspect", () => {
    expect(detectMisfire("VERDICT: PASS\nVERDICT: FAIL", "JUDGE-AMBIGUOUS")).toBe(true);
  });
});
