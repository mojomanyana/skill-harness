import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(readFileSync("packages/skill-harness/package.json", "utf8"));

describe("published meta-package Pi extension", () => {
  it("declares the bundled extension and all runtime siblings", () => {
    expect(manifest.pi).toEqual({ extensions: ["./dist/index.js"], skills: ["./SKILL.md"] });
    expect(manifest.dependencies.typebox).toBeUndefined();
    expect(manifest.peerDependencies.typebox).toBe("*");
    expect(manifest.peerDependenciesMeta.typebox).toEqual({ optional: true });
    expect(manifest.files).toEqual(expect.arrayContaining([
      "CHANGELOG.md",
      "dist/index.js",
      "pair-context.mjs",
      "SKILL.md",
      "docs/EVAL-AUTHORING.md",
      "docs/USAGE.md",
      "docs/MODEL-PROFILES.md",
      "assets/report.template.html",
      "assets/report.grade.js",
    ]));
  });

  it("replaces implicit profile text only in the no-tools evaluation child", async () => {
    const { default: install } = await import("../../skill-harness/pair-context.mjs");
    const saved = process.argv;
    const callbacks = new Map<string, (event: unknown) => {systemPrompt:string}>();
    const api = { on: (name:string, fn:(event:unknown)=>{systemPrompt:string}) => callbacks.set(name,fn) };
    try {
      process.argv = ["node","pi","--system-prompt","Fixed preamble","--append-system-prompt","Fixed skill",
        "--no-session","--no-mcp","--no-extensions","--no-skills","--no-context-files"];
      expect(() => install(api)).toThrow(/isolated evaluation/);
      expect(callbacks.size).toBe(0);
      process.argv.push("--no-tools");
      install(api);
    } finally { process.argv = saved; }
    expect([...callbacks.keys()]).toEqual(["before_agent_start"]);
    expect(callbacks.get("before_agent_start")!({systemPrompt:"PRIVATE_SETTINGS <cwd>PRIVATE_PATH</cwd>"}))
      .toEqual({systemPrompt:"Fixed preamble\n\nFixed skill"});
  });

  it("reads a skill that is too long for a command line from the file that the option names, as Pi does", async () => {
    const { default: install } = await import("../../skill-harness/pair-context.mjs");
    const folder = mkdtempSync(join(tmpdir(), "sh-pair-context-")), file = join(folder, "append.md"), saved = process.argv;
    const skill = `A long skill. ${"One more rule. ".repeat(10_000)}`;
    let before: (() => {systemPrompt:string}) | undefined;
    try {
      writeFileSync(file, skill);
      process.argv = ["node","pi","--system-prompt","Fixed preamble","--append-system-prompt",file,
        "--no-session","--no-mcp","--no-extensions","--no-skills","--no-context-files","--no-tools"];
      install({ on: (_name:string, fn:()=>{systemPrompt:string}) => { before = fn; } });
    } finally { process.argv = saved; rmSync(folder, { recursive: true, force: true }); }
    expect(before!()).toEqual({systemPrompt:"Fixed preamble\n\n" + skill});
  });

  it("declares a source-backed package entry for every local skill guide", () => {
    const skill = readFileSync("packages/skill-harness/SKILL.md", "utf8");
    const links = [...skill.matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)]
      .map((match) => match[1].split("#")[0])
      .filter((target) => target && !/^[a-z][a-z0-9+.-]*:/i.test(target));
    expect(links.length).toBeGreaterThan(0);
    for (const target of new Set(links)) {
      const path = posix.normalize(target);
      expect(manifest.files, `local guide ${path} must be included in npm`).toContain(path);
      // Canonical archive tests verify packaged bytes; ignored staging files need not exist in a clean checkout.
      expect(readFileSync(path).length, `linked guide ${path} must have a source`).toBeGreaterThan(0);
    }
  });

  it("ships byte-identical committed bundles and review assets", () => {
    const sameBytes = (left: string, right: string) =>
      expect(readFileSync(left).equals(readFileSync(right)), `${left} differs from ${right}`).toBe(true);
    sameBytes("packages/skill-harness/SKILL.md", "SKILL.md");
    sameBytes("packages/skill-harness/dist/index.js", "packages/pi-extension/dist/index.js");
    for (const file of ["report.template.html", "report.grade.js"]) {
      sameBytes(`packages/skill-harness/assets/${file}`, `assets/${file}`);
    }
  });
});
