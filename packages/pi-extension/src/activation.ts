import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "./commands.js";

/**
 * Harness model tools. They are registered inactive, so ordinary coding turns carry none of their
 * schemas or guidelines; they are activated for the rest of the session once skills become relevant.
 * Their exposure is "direct": with "deferred", Pi's tool_search finds them although they are inactive.
 */
export const HARNESS_TOOL_NAMES = ["skill_author", "skill_improvement", "skill_check_run"] as const;

/** Words in a user prompt that make skill authoring or evaluation relevant. */
const PROMPT_TRIGGER = /\b(?:skill_author|skill_check_run|skill_improvement|skill-harness|skills?|SKILL\.md|specification\.yaml)\b/i;
/** Pi's expansion of `/skill:<name> [args]` (agent-session `_expandSkillCommand`). */
const SKILL_BLOCK = /^<skill name="([^"]+)" location="[^"]*">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;
/** The same command as it was typed: a message sent while Pi is working is seen before Pi expands it. */
const SKILL_COMMAND = /^\/skill:(\S+)(?:\s+([\s\S]+))?$/;
/** Files whose change means a skill or its evaluation was edited. */
const SKILL_FILES = new Set(["SKILL.md", "specification.yaml"]);
/** This package's skill file by its folder: Pi reads spellings that `absolute` does not resolve, such as c:\, /c/, ~\ or an @ in front. */
const OWN_SKILL = /[\\/]skill-harness[\\/]SKILL\.md$/i;

/**
 * Whether a submitted prompt concerns skills. A `/skill:<name>` expansion counts only for this
 * package's own skill or by its trailing arguments: other skills' bodies say "skill" routinely.
 */
export function promptWantsHarness(prompt: unknown): boolean {
  if (typeof prompt !== "string") return false;
  const block = SKILL_BLOCK.exec(prompt) ?? SKILL_COMMAND.exec(prompt);
  if (block) return block[1] === "skill-harness" || PROMPT_TRIGGER.test(block[2] ?? "");
  return PROMPT_TRIGGER.test(prompt);
}

function absolute(path: string, cwd: string): string {
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
  const full = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  try { return realpathSync(full); } catch { return full; }
}

export interface HarnessToolResult {
  toolName?: string;
  input?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Whether a finished tool call made the Harness relevant: reading this package's own SKILL.md (the
 * model loading the skill on demand), editing or writing any SKILL.md or specification.yaml, or a
 * shell command naming skill-harness or reading its skill file.
 */
export function toolResultWantsHarness(event: HarnessToolResult, cwd: string, harnessSkillFiles: readonly string[]): boolean {
  if (!event || event.isError) return false;
  const input = event.input ?? {};
  const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : undefined;
  const own = new Set(harnessSkillFiles.map(file => absolute(file, cwd)));
  switch (event.toolName) {
    case "read": return path !== undefined && (OWN_SKILL.test(path) || own.has(absolute(path, cwd)));
    case "edit":
    case "write": return path !== undefined && SKILL_FILES.has(basename(path));
    case "bash": {
      const command = typeof input.command === "string" ? input.command : "";
      return /\bskill-harness\b/.test(command) || harnessSkillFiles.some(file => command.includes(file));
    }
    default: return false;
  }
}

/** Add the Harness tools to the active set. Idempotent; never removes another package's tools. */
export function activateHarnessTools(pi: ExtensionAPI): boolean {
  const surface = pi as ExtensionAPI & { setActiveTools?: (names: string[]) => void; getAllTools?: () => { name: string }[] };
  if (!surface.getActiveTools || !surface.setActiveTools) return false;
  const active = new Set(surface.getActiveTools());
  const registered = surface.getAllTools ? new Set(surface.getAllTools().map(tool => tool.name)) : undefined;
  let changed = false;
  for (const name of HARNESS_TOOL_NAMES) {
    if (!active.has(name) && (!registered || registered.has(name))) { active.add(name); changed = true; }
  }
  if (changed) surface.setActiveTools([...active]);
  return changed;
}

/**
 * Keep the Harness tools off the first request and activate them when skills become relevant:
 * a prompt about skills (including `/skill:skill-harness`), the model reading this package's
 * SKILL.md, a skill or specification file edit, or a `/skill-harness create|author` command
 * (which activates directly). Pi applies a change made in `before_agent_start` to that run's first
 * request and one made in `tool_result` to the next request of the same run.
 * `PI_HARNESS_EAGER_TOOLS=1` restores activation on every session start.
 */
export function registerHarnessActivation(pi: ExtensionAPI, harnessSkillFiles: readonly string[]): void {
  const activate = () => {
    try { activateHarnessTools(pi); } catch { /* Runtime actions are absent in loader-only harnesses. */ }
  };
  const eager = () => process.env.PI_HARNESS_EAGER_TOOLS === "1";
  pi.on("session_start", () => { if (eager()) activate(); });
  pi.on("before_agent_start", event => {
    if (eager() || promptWantsHarness((event as { prompt?: unknown } | undefined)?.prompt)) activate();
  });
  // A message sent while Pi is working joins the running turn, and no before_agent_start follows.
  pi.on("input", event => {
    if ((event as { streamingBehavior?: string }).streamingBehavior && promptWantsHarness(event.text)) activate();
  });
  pi.on("tool_result", (event, ctx) => {
    if (toolResultWantsHarness(event as HarnessToolResult, ctx?.cwd ?? process.cwd(), harnessSkillFiles)) activate();
  });
}
