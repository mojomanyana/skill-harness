import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { piAdapter } from "../src/pi.js";
import { runPiJson } from "../src/pi-json.js";

/**
 * Real processes, because the limit is the system's: a command line holds 32,767
 * characters on Windows and 128 KiB per argument on Linux. The stand-in for Pi
 * reads its input as Pi does (standard input, then the message after `-p`; a
 * prompt value that names a file is that file) and answers with what reached it.
 */
const STAND_IN = `
const fs = require("node:fs"), { createHash } = require("node:crypto");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.6.1"); process.exit(); }
const after = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
// Pi takes such a word for an option or for the name of a file.
if (/^(?:@|-(?!--))/.test(after("-p") ?? "")) { console.error("Unknown option or file not found"); process.exit(1); }
let piped = "";
try { piped = fs.readFileSync(0, "utf8").trim(); } catch {}
const told = text => text === undefined ? null : [text.length, createHash("sha256").update(text).digest("hex")];
const append = after("--append-system-prompt");
const file = append !== undefined && fs.existsSync(append);
const answer = JSON.stringify({ prompt: told(piped + (after("-p") ?? "")), piped: piped !== "", system: told(file ? fs.readFileSync(append, "utf8") : append), file });
if (args.includes("NOISY")) process.stderr.write("first line\\n" + "noise ".repeat(100000) + "\\nthe reason at the end\\n");
if (!args.includes("json")) { console.log(answer); process.exit(); }
const say = event => fs.writeSync(1, JSON.stringify(event) + "\\n");
if (args.includes("PICTURES")) {
  const result = { content: [{ type: "image", data: "A".repeat(3e6), mimeType: "image/png" }] };
  const messages = [];
  for (let i = 0; i < 6; i++) {
    const message = { role: "toolResult", toolCallId: "c" + i, toolName: "read", ...result };
    say({ type: "tool_execution_start", toolCallId: "c" + i, toolName: "read", args: { path: i + ".png" } });
    say({ type: "tool_execution_end", toolCallId: "c" + i, toolName: "read", result, isError: false });
    say({ type: "message_start", message }); say({ type: "message_end", message });
    messages.push(message); say({ type: "turn_end", toolResults: [message] });
  }
  say({ type: "agent_end", messages });
}
say({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" } });
say({ type: "agent_settled" });
`;
const model = { provider: "fixture", model: "x" };
const sent = (text: string) => [text.length, createHash("sha256").update(text).digest("hex")];
const long = (name: string) => `${name} starts.\n${`"${name}" goes on with ümlauts and \\ signs. `.repeat(9000)}\n${name} ends.`;
const PATH = process.env.PATH;
const waiting = () => readdirSync(tmpdir()).filter(name => name.startsWith("sc-pi-prompt-"));
let bin: string, before: string[];

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "sh-long-input-"));
  writeFileSync(join(bin, "pi.cjs"), STAND_IN);
  writeFileSync(join(bin, "pi"), `#!/usr/bin/env node\nrequire(${JSON.stringify(join(bin, "pi.cjs"))});\n`);
  chmodSync(join(bin, "pi"), 0o755);
  // The form in which npm installs a program on Windows
  writeFileSync(join(bin, "pi.cmd"), '@"node"  "%dp0%\\pi.cjs" %*\r\n');
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  before = waiting();
});
afterAll(() => { process.env.PATH = PATH; rmSync(bin, { recursive: true, force: true }); });

describe("a text that is longer than a command line", () => {
  it("reaches the judge whole", async () => {
    const prompt = long("Transcript");
    expect(prompt.length).toBeGreaterThan(400_000);
    const structured = JSON.parse((await piAdapter.judgeStructured!({ prompt, model, cwd: bin })).raw);
    expect(structured).toMatchObject({ prompt: sent(prompt), piped: true });
    expect(JSON.parse(await piAdapter.judge({ prompt, model, cwd: bin }))).toMatchObject({ prompt: sent(prompt), piped: true });
  });

  it("reaches the subject whole: the task, and a long skill as a file", async () => {
    const skill = long("Skill"), task = long("Task");
    writeFileSync(join(bin, "SKILL.md"), skill);
    const req = { skillDir: bin, model, mode: "force" as const, turns: [task, "Go on."], cwd: bin };
    const run = await piAdapter.runStructured!(req);
    const [first, second] = run.traces.map(trace => JSON.parse(trace.final_text));
    expect(first).toMatchObject({ prompt: sent(task), system: sent(skill), file: true });
    expect(second).toMatchObject({ prompt: sent("Go on."), system: sent(skill), file: true });
    const text = await piAdapter.run({ ...req, turns: ["Hi."], systemPromptFile: join(bin, "SKILL.md") });
    expect(text).toContain(JSON.stringify(sent(skill)));
    expect(waiting()).toEqual(before);
  });

  it("reaches the subject and the judge also when it starts like an option or a file name", async () => {
    const list = "- Fix the first point\n- then the second", file = "@README.md is out of date. Update it.";
    const run = await piAdapter.runStructured!({ skillDir: bin, model, mode: "red", turns: [list, file], cwd: bin });
    expect(run.traces.map(trace => JSON.parse(trace.final_text).prompt)).toEqual([sent(list), sent(file)]);
    expect(JSON.parse(await piAdapter.judge({ prompt: list, model, cwd: bin })).prompt).toEqual(sent(list));
  }, 20_000);

  it("stays an argument when it fits", async () => {
    writeFileSync(join(bin, "SKILL.md"), "Say hello.");
    const run = await piAdapter.runStructured!({ skillDir: bin, model, mode: "force", turns: ["Hi."], cwd: bin });
    expect(JSON.parse(run.traces[0].final_text)).toMatchObject({ prompt: sent("Hi."), piped: false, system: sent("Say hello."), file: false });
  });
});

describe("a run that prints much", () => {
  const start = (word: string) => runPiJson({ args: ["--mode", "json", word], cwd: bin, timeoutMs: 60_000, piVersion: "1.6.1",
    subject: model, scenarioId: "A1", mode: "red", rep: 0, turn: 0 });

  it("is read to its end when it looked at pictures", async () => {
    const run = await start("PICTURES");
    expect(run.isComplete).toBe(true);
    expect(run.trace.tool_calls).toHaveLength(6);
    expect(run.trace.tool_calls[5].result.bytes).toBeGreaterThan(3e6);
  });

  it("keeps the end of the error output, where the reason stands, and says what is missing", async () => {
    const run = await start("NOISY");
    expect(run.stderr).toMatch(/^first line\n/);
    expect(run.stderr).toMatch(/\d+ bytes of error output left out/);
    expect(run.stderr).toMatch(/the reason at the end\n$/);
    expect(run.stderr.length).toBeLessThan(200_000);
  });
});
