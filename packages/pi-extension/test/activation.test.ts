import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import factory from "../src/index.js";
import { HARNESS_TOOL_NAMES, promptWantsHarness, toolResultWantsHarness } from "../src/activation.js";
import { handleAuthoringCommand } from "../src/authoring.js";

type Handler = (event?: unknown, ctx?: unknown) => unknown;

/** A Pi stand-in that applies Pi 1.6.1's registration rule: only declarable tools with defaultActive !== false start active. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const registered: { name: string; exposure?: string; defaultActive?: boolean }[] = [];
  let active = ["read", "bash", "edit", "write", "delegate"];
  const pi: any = {
    registerCommand() {},
    registerTool(def: any) {
      registered.push(def);
      if ((def.exposure ?? "direct") === "direct" && def.defaultActive !== false) active.push(def.name);
    },
    on(event: string, fn: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    getActiveTools: () => [...active],
    getAllTools: () => registered.map(tool => ({ name: tool.name })),
    setActiveTools(names: string[]) { active = [...new Set(names)]; },
    sendUserMessage() {},
  };
  const emit = async (event: string, payload?: unknown, ctx: unknown = { cwd: process.cwd() }) => {
    for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
  };
  return { pi, emit, active: () => active, registered };
}

const harnessActive = (names: string[]) => HARNESS_TOOL_NAMES.filter(name => names.includes(name));
const ownSkill = join(process.cwd(), "SKILL.md");

afterEach(() => { delete process.env.PI_HARNESS_EAGER_TOOLS; });

describe("Harness tool activation", () => {
  it("registers every Harness tool inactive, so none is declared on the first request", async () => {
    const { pi, emit, active, registered } = fakePi();
    factory(pi);
    expect(registered.map(tool => tool.name)).toEqual(expect.arrayContaining([...HARNESS_TOOL_NAMES]));
    for (const tool of registered) expect(tool.defaultActive, tool.name).toBe(false);
    await emit("session_start", { reason: "startup" });
    await emit("before_agent_start", { prompt: "Add a --verbose flag to the CLI in src/cli.js and a test for it." });
    expect(harnessActive(active())).toEqual([]);
    expect(active()).toContain("delegate");
  });

  it("activates all Harness tools for the same run when the prompt is about skills, keeping other tools", async () => {
    const { pi, emit, active } = fakePi();
    factory(pi);
    await emit("before_agent_start", { prompt: "Create a skill that drafts release notes" });
    expect(harnessActive(active())).toEqual([...HARNESS_TOOL_NAMES]);
    expect(active()).toEqual(expect.arrayContaining(["read", "bash", "edit", "write", "delegate"]));
    const before = active();
    await emit("before_agent_start", { prompt: "now something unrelated" });
    expect(active()).toEqual(before);
  });

  it("activates when the model reads this package's SKILL.md, the on-demand skill load", async () => {
    const { pi, emit, active } = fakePi();
    factory(pi);
    await emit("before_agent_start", { prompt: "I need a social media manager role" });
    expect(harnessActive(active())).toEqual([]);
    await emit("tool_result", { toolName: "read", input: { path: join(process.cwd(), "packages", "pi-extension", "src", "index.ts") }, isError: false });
    expect(harnessActive(active())).toEqual([]);
    await emit("tool_result", { toolName: "read", input: { path: ownSkill }, isError: false });
    expect(harnessActive(active())).toEqual([...HARNESS_TOOL_NAMES]);
  });

  // Such a message joins the running turn: Pi reports it with "input", and no before_agent_start follows.
  it("activates when a message about skills arrives while Pi is working", async () => {
    for (const streamingBehavior of ["steer", "followUp"]) {
      const { pi, emit, active } = fakePi();
      factory(pi);
      await emit("before_agent_start", { prompt: "What is in the README?" });
      await emit("input", { text: "Use the shorter title.", source: "interactive", streamingBehavior });
      await emit("input", { text: "/skill:build fix the paginate bug", source: "interactive", streamingBehavior });
      expect(harnessActive(active()), streamingBehavior).toEqual([]);
      await emit("input", { text: "Also create a skill that drafts release notes", source: "interactive", streamingBehavior });
      expect(harnessActive(active()), streamingBehavior).toEqual([...HARNESS_TOOL_NAMES]);
    }
  });

  it("activates after a skill or specification edit, and on /skill-harness create", async () => {
    const edited = fakePi();
    factory(edited.pi);
    await edited.emit("tool_result", { toolName: "edit", input: { path: "skills/build/SKILL.md", edits: [] }, isError: false });
    expect(harnessActive(edited.active())).toEqual([...HARNESS_TOOL_NAMES]);

    const command = fakePi();
    factory(command.pi);
    await handleAuthoringCommand(command.pi, "create a release-notes skill", { cwd: process.cwd(), hasUI: false, ui: { notify() {} }, model: { provider: "p", id: "m" } } as any);
    expect(harnessActive(command.active())).toEqual([...HARNESS_TOOL_NAMES]);
  });

  it("PI_HARNESS_EAGER_TOOLS=1 restores activation at session start", async () => {
    process.env.PI_HARNESS_EAGER_TOOLS = "1";
    const { pi, emit, active } = fakePi();
    factory(pi);
    await emit("session_start", { reason: "startup" });
    expect(harnessActive(active())).toEqual([...HARNESS_TOOL_NAMES]);
  });

  it("tolerates a loader-only runtime without tool-state actions", async () => {
    const { pi, emit } = fakePi();
    delete pi.setActiveTools;
    factory(pi);
    await expect(emit("before_agent_start", { prompt: "test the ponytail skill" })).resolves.toBeUndefined();
  });

  // Pi's tool_search finds inactive tools with the exposure "deferred" or "codemode". Two of these tools had "deferred",
  // so a search for a sub-agent or a saved note loaded their long descriptions into work that has nothing to do with skills.
  it("keeps every Harness tool out of tool_search, and declarable under an explicit --tools allowlist", () => {
    const { pi, registered } = fakePi();
    factory(pi);
    expect(registered.map(tool => [tool.name, tool.exposure]).sort()).toEqual([...HARNESS_TOOL_NAMES].sort().map(name => [name, "direct"]));
  });

  // The skill is what brings the tools when the user never says "skill". One sentence is enough to find it; every request pays for more.
  it("offers this package's skill to the model with one sentence", () => {
    const head = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(ownSkill, "utf8"))![1];
    expect(head).toMatch(/^description: Create, test and improve [^.\n]+\.$/m);
    expect(head).not.toContain("disable-model-invocation");
  });
});

describe("activation triggers", () => {
  it("matches prompts about skills, Harness tools and skill files only", () => {
    for (const prompt of ["Test the ponytail skill.", "Did my SKILL.md edit help?", "run skill_check_run", "use skill-harness", "fix tests/specification.yaml", "list my skills"]) {
      expect(promptWantsHarness(prompt), prompt).toBe(true);
    }
    for (const prompt of ["Add a --verbose flag to the CLI in src/cli.js and a test for it.", "skillful refactor", "", undefined]) {
      expect(promptWantsHarness(prompt), String(prompt)).toBe(false);
    }
  });

  it("counts a /skill: expansion only for this skill or by its arguments", () => {
    const block = (name: string, body: string, args?: string) =>
      `<skill name="${name}" location="/x/${name}/SKILL.md">\nReferences are relative to /x/${name}.\n\n${body}\n</skill>${args ? `\n\n${args}` : ""}`;
    expect(promptWantsHarness(block("build", "Use this skill for every change. Read the skills list.", "fix the paginate bug"))).toBe(false);
    expect(promptWantsHarness(block("build", "Use this skill.", "then improve the review skill"))).toBe(true);
    expect(promptWantsHarness(block("skill-harness", "Develop skills in Pi"))).toBe(true);
  });

  it("counts a typed /skill: command like its expansion", () => {
    expect(promptWantsHarness("/skill:build fix the paginate bug")).toBe(false);
    expect(promptWantsHarness("/skill:build")).toBe(false);
    expect(promptWantsHarness("/skill:build then improve the review skill")).toBe(true);
    expect(promptWantsHarness("/skill:skill-harness")).toBe(true);
  });

  // Pi's read tool takes all of these. Without the tools, the model holds instructions it cannot follow.
  it("knows this package's skill file in every spelling that Pi reads", () => {
    const own = "C:\\Users\\a\\.pi\\agent\\npm\\node_modules\\skill-harness\\SKILL.md";
    for (const path of [own, own.replace("C:", "c:"), own.toLowerCase(), own.replaceAll("\\", "/"), `@${own}`, "/c/Users/a/.pi/agent/npm/node_modules/skill-harness/SKILL.md", "~\\.pi\\agent\\npm\\node_modules\\skill-harness\\SKILL.md"]) {
      expect(toolResultWantsHarness({ toolName: "read", input: { path } }, tmpdir(), [own]), path).toBe(true);
    }
    for (const path of ["C:\\Users\\a\\skill-harness\\README.md", "C:\\Users\\a\\my-skill-harness\\SKILL.md", "skills/build/SKILL.md"]) {
      expect(toolResultWantsHarness({ toolName: "read", input: { path } }, tmpdir(), [own]), path).toBe(false);
    }
  });

  it("matches only successful relevant tool results", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-activation-"));
    const skill = join(dir, "SKILL.md");
    writeFileSync(skill, "---\nname: skill-harness\n---\n");
    expect(toolResultWantsHarness({ toolName: "read", input: { path: "SKILL.md" } }, dir, [skill])).toBe(true);
    expect(toolResultWantsHarness({ toolName: "read", input: { path: skill }, isError: true }, dir, [skill])).toBe(false);
    expect(toolResultWantsHarness({ toolName: "read", input: { path: join(dir, "other", "SKILL.md") } }, dir, [skill])).toBe(false);
    expect(toolResultWantsHarness({ toolName: "write", input: { path: "evals/demo/tests/specification.yaml", content: "" } }, dir, [skill])).toBe(true);
    expect(toolResultWantsHarness({ toolName: "edit", input: { path: "src/cli.js" } }, dir, [skill])).toBe(false);
    expect(toolResultWantsHarness({ toolName: "bash", input: { command: "npx skill-harness lint all --skills ." } }, dir, [skill])).toBe(true);
    expect(toolResultWantsHarness({ toolName: "bash", input: { command: "npm test" } }, dir, [skill])).toBe(false);
  });
});
