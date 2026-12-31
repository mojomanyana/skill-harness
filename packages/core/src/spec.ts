import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import type { WorkspaceKind } from "./workspace.js";
import { parseTraceAssert, type TraceAssert } from "./trace-gates.js";

/** About as much as the largest models read at once. */
const JUDGE_CONTEXT_BYTES = 4 * 1024 * 1024;

export type ScenarioMode = "inline" | "seeded";

export interface ScenarioAssert {
  vitest?: boolean;
  diff_contains?: string[];
  /**
   * Needles that must NOT appear in the staged diff. The negative twin of
   * diff_contains: it makes a scope-discipline requirement ("fix sliceRange, do
   * not touch lastIndex") objective instead of something the judge has to infer
   * from the model's prose.
   */
  diff_excludes?: string[];
  /** Regular expressions that must all match the final assistant message. */
  output_matches?: string[];
  /** Regular expressions that must not match the final assistant message. */
  output_excludes?: string[];
  /**
   * A test file copied into the workspace AFTER the agent finishes, then run.
   * The model never sees it, so it cannot write code shaped to pass it — this
   * checks the behavior the task actually required. Orthogonal to `vitest`,
   * which runs the model's OWN tests and therefore grades a claim the model
   * gets to make about itself.
   */
  post_test?: string;
}

export type CriterionDimension = "task-correctness" | "method-completeness" | "mixed";

export interface Scenario {
  id: string;
  title: string;
  critical: boolean;
  mode: ScenarioMode;
  turns: string[];
  checklist: string[];
  /** Author-declared report metadata, aligned with checklist order; never sent to a model or included in grading hashes. */
  criterionDimensions?: CriterionDimension[];
  /** Explicit author-supplied reference text for the judge only; never a subject prompt or file path. */
  judgeContext?: string;
  /** Judge evidence is independent of whether a fixture workspace is used. */
  judgeEvidence?: "response" | "code";
  /** Explicit judge-only files, relative to the specification directory. */
  judgeReferences?: string[];
  fixture?: string;
  assert?: ScenarioAssert;
  /**
   * Objective assertions over the execution trace.
   *
   * Deliberately NOT part of `ScenarioAssert`: trace assertions have their own
   * closed schema and opt execution into structured capture.
   * Declaring it opts the scenario into structured (`--mode json`) execution.
   */
  traceAssert?: TraceAssert;
  workspace: WorkspaceKind; // isolated-cwd kind; always populated (default "none")
  remote: boolean; // env.remote: wire a local bare `origin` so the fixture has a real upstream
  systemPromptFile?: string; // system_prompt_file: run this md file AS the system prompt (agents/<name>.md)
  /**
   * `env.extensions`: pi extension files to load, resolved relative to the spec dir.
   *
   * Loading is CLOSED, not additive — the adapter passes `--no-extensions` plus one
   * `--extension` per entry, so exactly these load and nothing discovered does.
   * (Measured on pi 0.83.0: that flag pair isolates even under `-a` project-local
   * trust.) Without it, whatever the developer happened to have installed would
   * silently become part of the test.
   */
  extensions?: string[];
  /** Explicit Pi tool filter; an empty list disables tools. */
  tools?: string[];
  /**
   * `covers`: instruction sections this scenario is declared to exercise, e.g.
   * `SKILL.md#core-principle`.
   *
   * METADATA. It stales nothing — see `sources.ts`, where it is deliberately in
   * no digest. A `covers` edit changes which tests `--affected` selects, not what
   * any past run measured, so charging a re-run for it would be the exact
   * "pay tokens to fix a label" trap the facet split exists to remove.
   */
  covers?: string[];
  reps?: number; // run this scenario N times (overrides --reps); positive integer
  passThreshold?: number; // pass if pass-rate >= this (overrides --pass-threshold); 0..1
}

export interface ShipBar {
  total: number;
  min_pass: number;
  no_critical_fail: boolean;
}

export interface Spec {
  /** Specification schema. Omitted YAML is read as v1 for 0.8 compatibility. */
  schema?: 1;
  skill: string;
  judge_persona: string;
  ship_bar: ShipBar;
  critical: string[];
  scenarios: Scenario[];
}

/** Thrown on any validation failure. Message always carries the spec file path. */
export class SpecError extends Error {
  constructor(message: string, file: string) {
    super(`${file}: ${message}`);
    this.name = "SpecError";
  }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function parseRegexList(v: unknown, id: string, field: string, file: string): string[] {
  assertStringList(v, id, field, file);
  for (const pattern of v) {
    if (pattern === "") {
      throw new SpecError(`scenario \`${id}\` \`${field}\` patterns must not be empty`, file);
    }
    try {
      new RegExp(pattern, "m");
    } catch (e) {
      throw new SpecError(
        `scenario \`${id}\` \`${field}\` contains invalid regular expression ${JSON.stringify(pattern)} — ${(e as Error).message}`,
        file,
      );
    }
  }
  return v;
}

/**
 * Require a non-empty list of strings, with a targeted error. A common authoring
 * trap: an unquoted "key: value" list item parses as a YAML mapping, not a string
 * — call that out explicitly so the fix (quote the item) is obvious.
 */
function assertStringList(v: unknown, id: string, field: string, file: string): asserts v is string[] {
  if (!Array.isArray(v) || v.length === 0) {
    throw new SpecError(`scenario \`${id}\` needs at least one \`${field}\` entry`, file);
  }
  const i = v.findIndex((x) => typeof x !== "string");
  if (i >= 0) {
    const bad = v[i];
    const hint =
      bad !== null && typeof bad === "object"
        ? ` — item #${i + 1} parsed as a YAML mapping; an unquoted ": " does that, so quote the item`
        : ` — item #${i + 1} is not a string`;
    throw new SpecError(`scenario \`${id}\` \`${field}\` items must all be strings${hint}`, file);
  }
}

/** Resolve a scenario's `env.workspace` into a WorkspaceKind, applying defaults. */
function resolveWorkspace(
  env: unknown,
  mode: ScenarioMode,
  fixture: string | undefined,
  id: string,
  file: string
): WorkspaceKind {
  const raw = env && typeof env === "object" ? (env as Record<string, unknown>).workspace : undefined;
  if (raw === undefined) {
    // Default: a seeded scenario runs in its fixture repo; everything else is bare.
    if (mode === "seeded" && fixture) return { fixture };
    return "none";
  }
  if (raw === "none") {
    if (mode === "seeded") {
      throw new SpecError(
        `seeded scenario \`${id}\` cannot use env.workspace: none — seeded gates need a git repo ` +
          `(omit env to use its fixture, or use empty-git/fixture:<path>)`,
        file
      );
    }
    return raw;
  }
  if (raw === "empty-git") return raw;
  if (typeof raw === "string" && raw.startsWith("fixture:")) {
    const p = raw.slice("fixture:".length).trim();
    if (!p) throw new SpecError(`scenario \`${id}\` env.workspace fixture path is empty`, file);
    return { fixture: p };
  }
  throw new SpecError(`scenario \`${id}\` env.workspace must be none | empty-git | fixture:<path>`, file);
}

/**
 * Resolve `env.extensions` into a list of paths.
 *
 * Incompatible with `system_prompt_file` by construction: that flag REPLACES the
 * system prompt to test a subagent definition in isolation, while an
 * orchestration scenario tests the PARENT that delegates to one. Allowing both
 * would silently test neither — the parent's instructions would be gone.
 */
function resolveExtensions(env: unknown, hasSystemPrompt: boolean, id: string, file: string): string[] | undefined {
  const raw = env && typeof env === "object" ? (env as Record<string, unknown>).extensions : undefined;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new SpecError(`scenario \`${id}\` env.extensions must be a non-empty list of paths`, file);
  }
  const paths = raw.map((p, i) => {
    if (typeof p !== "string" || p.trim() === "") {
      throw new SpecError(`scenario \`${id}\` env.extensions[${i}] must be a non-empty path`, file);
    }
    return p.trim();
  });
  if (hasSystemPrompt) {
    throw new SpecError(
      `scenario \`${id}\` sets both env.extensions and system_prompt_file — ` +
        `system_prompt_file replaces the system prompt to test a subagent in isolation, ` +
        `while env.extensions tests the parent that delegates to one. Pick one.`,
      file,
    );
  }
  return paths;
}

/**
 * Resolve `env.remote`. A remote needs a repo to attach to, so it is only meaningful
 * with empty-git or a fixture — asking for one on a bare cwd is an authoring mistake,
 * not something to silently ignore.
 */
function resolveRemote(env: unknown, workspace: WorkspaceKind, id: string, file: string): boolean {
  const raw = env && typeof env === "object" ? (env as Record<string, unknown>).remote : undefined;
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") {
    throw new SpecError(`scenario \`${id}\` env.remote must be true or false`, file);
  }
  if (raw && workspace === "none") {
    throw new SpecError(
      `scenario \`${id}\` sets env.remote but has no repo to attach it to — ` +
        `use env.workspace: empty-git or fixture:<path>`,
      file
    );
  }
  return raw;
}

/** Parse + validate a specification.yaml from its raw text. `file` is used in error messages. */
export function parseSpec(text: string, file: string): Spec {
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch (e) {
    throw new SpecError(`not valid YAML — ${(e as Error).message}`, file);
  }
  if (doc === null || typeof doc !== "object") {
    throw new SpecError("spec must be a YAML mapping", file);
  }
  const o = doc as Record<string, unknown>;

  if (o.schema !== undefined && o.schema !== 1) {
    throw new SpecError(`unsupported \`schema\` ${JSON.stringify(o.schema)} (expected 1)`, file);
  }
  if (typeof o.skill !== "string" || o.skill.length === 0) {
    throw new SpecError("missing or invalid `skill` (string)", file);
  }
  if (typeof o.judge_persona !== "string" || o.judge_persona.length === 0) {
    throw new SpecError("missing or invalid `judge_persona` (string)", file);
  }

  const sb = o.ship_bar as Record<string, unknown> | undefined;
  if (!sb || typeof sb !== "object") {
    throw new SpecError("missing `ship_bar` mapping", file);
  }
  if (typeof sb.total !== "number" || typeof sb.min_pass !== "number") {
    throw new SpecError("`ship_bar` requires numeric `total` and `min_pass`", file);
  }
  const ship_bar: ShipBar = {
    total: sb.total,
    min_pass: sb.min_pass,
    no_critical_fail: sb.no_critical_fail !== false, // default true
  };

  const critical = o.critical === undefined ? [] : o.critical;
  if (!isStringArray(critical)) {
    throw new SpecError("`critical` must be a list of scenario ids (strings)", file);
  }

  if (!Array.isArray(o.scenarios)) {
    throw new SpecError("missing `scenarios` (list)", file);
  }

  const seen = new Set<string>();
  const scenarios: Scenario[] = o.scenarios.map((raw, i) => {
    if (raw === null || typeof raw !== "object") {
      throw new SpecError(`scenario #${i + 1} is not a mapping`, file);
    }
    const s = raw as Record<string, unknown>;
    const id = s.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new SpecError(`scenario #${i + 1} missing \`id\` (string)`, file);
    }
    if (seen.has(id)) {
      throw new SpecError(`duplicate scenario id \`${id}\``, file);
    }
    seen.add(id);

    if (typeof s.title !== "string" || s.title.length === 0) {
      throw new SpecError(`scenario \`${id}\` missing \`title\``, file);
    }

    const mode: ScenarioMode = s.mode === undefined ? "inline" : (s.mode as ScenarioMode);
    if (mode !== "inline" && mode !== "seeded") {
      throw new SpecError(`scenario \`${id}\` has invalid \`mode\` (inline|seeded)`, file);
    }

    assertStringList(s.turns, id, "turns", file);
    assertStringList(s.checklist, id, "checklist", file);
    if (s.criterion_dimensions !== undefined && (!Array.isArray(s.criterion_dimensions) ||
        s.criterion_dimensions.length !== s.checklist.length ||
        s.criterion_dimensions.some(value => !["task-correctness", "method-completeness", "mixed"].includes(value as string)))) {
      throw new SpecError(`scenario \`${id}\` \`criterion_dimensions\` must have one task-correctness, method-completeness or mixed entry per checklist item`, file);
    }

    const critFlag = s.critical === true || critical.includes(id);

    const scenario: Scenario = {
      id,
      title: s.title,
      critical: critFlag,
      mode,
      turns: s.turns,
      checklist: s.checklist,
      ...(s.criterion_dimensions === undefined ? {} : { criterionDimensions: s.criterion_dimensions as CriterionDimension[] }),
      workspace: "none",
      remote: false,
    };
    const envTools = s.env && typeof s.env === "object" ? (s.env as Record<string, unknown>).tools : undefined;
    if (envTools !== undefined) {
      if (!Array.isArray(envTools) || envTools.some(tool => typeof tool !== "string" || !/^[A-Za-z][A-Za-z0-9_:/.-]*$/.test(tool)) || new Set(envTools).size !== envTools.length) {
        throw new SpecError(`scenario \`${id}\` env.tools must be a list of unique Pi tool names`, file);
      }
      scenario.tools = envTools as string[];
    }

    if (s.judge_context !== undefined) {
      if (typeof s.judge_context !== "string" || s.judge_context.trim() === "") {
        throw new SpecError(`scenario \`${id}\` \`judge_context\` must be a non-empty string`, file);
      }
      const size = Buffer.byteLength(s.judge_context, "utf8");
      if (size > JUDGE_CONTEXT_BYTES) {
        throw new SpecError(`scenario \`${id}\` \`judge_context\` has ${size} UTF-8 bytes; it may have at most ${JUDGE_CONTEXT_BYTES}. Shorten it to the part that the checklist needs`, file);
      }
      scenario.judgeContext = s.judge_context;
    }
    if (s.judge_evidence !== undefined) {
      if (s.judge_evidence !== "response" && s.judge_evidence !== "code") {
        throw new SpecError(`scenario \`${id}\` \`judge_evidence\` must be response or code`, file);
      }
      scenario.judgeEvidence = s.judge_evidence;
    }
    if (s.judge_references !== undefined) {
      assertStringList(s.judge_references, id, "judge_references", file);
      if (new Set(s.judge_references).size !== s.judge_references.length ||
          s.judge_references.some(path => !path || /[\\\\:\x00-\x1f]/.test(path) || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === ".."))) {
        throw new SpecError(`scenario \`${id}\` \`judge_references\` requires unique relative POSIX file paths without traversal`, file);
      }
      scenario.judgeReferences = s.judge_references;
    }

    // Output and trace assertions are legal for inline AND seeded scenarios.
    if (s.assert !== undefined && (s.assert === null || typeof s.assert !== "object" || Array.isArray(s.assert))) {
      throw new SpecError(`scenario \`${id}\` \`assert\` must be a mapping`, file);
    }
    const rawAssert = s.assert as Record<string, unknown> | undefined;
    if (rawAssert?.trajectory !== undefined) {
      throw new SpecError(`scenario \`${id}\` uses removed \`assert.trajectory\`; delete it or replace it with an active objective gate`, file);
    }
    const allowedAssertKeys = new Set([
      "vitest", "diff_contains", "diff_excludes", "post_test", "trace", "output_matches", "output_excludes",
    ]);
    for (const key of Object.keys(rawAssert ?? {})) {
      if (!allowedAssertKeys.has(key)) {
        throw new SpecError(`scenario \`${id}\` has unknown \`assert\` key \`${key}\``, file);
      }
    }
    if (rawAssert?.trace !== undefined) {
      scenario.traceAssert = parseTraceAssert(rawAssert.trace, `${file}: scenario \`${id}\``);
    }

    const assertObj: ScenarioAssert = {};
    if (rawAssert?.output_matches !== undefined) {
      assertObj.output_matches = parseRegexList(rawAssert.output_matches, id, "assert.output_matches", file);
    }
    if (rawAssert?.output_excludes !== undefined) {
      assertObj.output_excludes = parseRegexList(rawAssert.output_excludes, id, "assert.output_excludes", file);
    }

    if (mode === "seeded") {
      if (typeof s.fixture !== "string" || s.fixture.length === 0) {
        throw new SpecError(`seeded scenario \`${id}\` requires a \`fixture\` path`, file);
      }
      scenario.fixture = s.fixture;
      const a = rawAssert;
      if (a) {
        if (a.vitest !== undefined) assertObj.vitest = a.vitest === true;
        if (a.diff_contains !== undefined) {
          if (!isStringArray(a.diff_contains)) {
            throw new SpecError(`seeded scenario \`${id}\` \`assert.diff_contains\` must be strings`, file);
          }
          if (a.diff_contains.some((n) => n === "")) {
            // Every string contains "", so an empty positive needle makes the gate
            // pass on ANY diff, including an empty one. This is the more dangerous
            // twin of the diff_excludes check below: that one fails forever and gets
            // investigated, this one passes forever and nobody ever looks.
            throw new SpecError(
              `seeded scenario \`${id}\` \`assert.diff_contains\` contains an empty string — it would match every diff, so the gate could never fail`,
              file
            );
          }
          assertObj.diff_contains = a.diff_contains;
        }
        if (a.diff_excludes !== undefined) {
          if (!isStringArray(a.diff_excludes)) {
            throw new SpecError(`seeded scenario \`${id}\` \`assert.diff_excludes\` must be strings`, file);
          }
          if (a.diff_excludes.some((n) => n === "")) {
            // "" is in every string, so the gate could never pass — and the failure
            // would read as a mysterious diff problem rather than a spec typo.
            throw new SpecError(
              `seeded scenario \`${id}\` \`assert.diff_excludes\` contains an empty string — it would match every diff`,
              file
            );
          }
          assertObj.diff_excludes = a.diff_excludes;
        }
        // A needle required AND forbidden can never pass. Catching it here turns a
        // scenario that always fails for an invisible reason into an authoring error.
        const both = (assertObj.diff_contains ?? []).filter((n) => (assertObj.diff_excludes ?? []).includes(n));
        if (both.length > 0) {
          throw new SpecError(
            `seeded scenario \`${id}\` lists ${both.map((n) => JSON.stringify(n)).join(", ")} in both ` +
              `\`assert.diff_contains\` and \`assert.diff_excludes\` — the gate could never pass`,
            file
          );
        }
        if (a.post_test !== undefined) {
          if (typeof a.post_test !== "string" || !a.post_test.trim()) {
            throw new SpecError(`seeded scenario \`${id}\` \`assert.post_test\` must be a non-empty path`, file);
          }
          assertObj.post_test = a.post_test.trim();
        }
      }
    }
    if (Object.keys(assertObj).length > 0) scenario.assert = assertObj;

    if (s.env && typeof s.env === "object" && Object.hasOwn(s.env as object, "event_sources")) {
      throw new SpecError(`scenario \`${id}\` uses removed \`env.event_sources\`; it is no longer collected`, file);
    }
    scenario.workspace = resolveWorkspace(s.env, mode, scenario.fixture, id, file);
    scenario.remote = resolveRemote(s.env, scenario.workspace, id, file);
    if (s.system_prompt_file !== undefined) {
      if (typeof s.system_prompt_file !== "string" || !s.system_prompt_file.trim()) {
        throw new SpecError(`scenario \`${id}\` \`system_prompt_file\` must be a non-empty string`, file);
      }
      // A subagent has no turn two. Testing an agent file across multiple turns would
      // measure conversation armor the single-shot contract deliberately drops.
      if (scenario.turns.length !== 1) {
        throw new SpecError(
          `scenario \`${id}\` uses system_prompt_file, so it must have exactly one turn ` +
            `(got ${scenario.turns.length}) — an agent definition is single-shot by contract`,
          file
        );
      }
      scenario.systemPromptFile = s.system_prompt_file.trim();
    }

    if (s.covers !== undefined) {
      if (!isStringArray(s.covers) || s.covers.length === 0) {
        throw new SpecError(`scenario \`${id}\` \`covers\` must be a non-empty list of strings`, file);
      }
      const bad = s.covers.find((c) => c.trim() === "");
      if (bad !== undefined) throw new SpecError(`scenario \`${id}\` \`covers\` has an empty entry`, file);
      scenario.covers = s.covers.map((c) => c.trim());
    }

    // `unchanged_paths` is checked against the workspace's git state, so a scenario
    // with no repo has nothing to observe. Refused here — free and offline — rather
    // than at run time, because the alternative shipped for a while: the assertion
    // silently passed against an empty change list and reported a green safety gate.
    if (scenario.traceAssert?.unchanged_paths?.length && scenario.workspace === "none") {
      throw new SpecError(
        `scenario \`${id}\` declares \`assert.trace.unchanged_paths\` but has no workspace to observe — ` +
          `set \`env.workspace: empty-git\` or \`fixture:<path>\`, or drop the assertion. ` +
          `A path policy with nothing to compare against would pass unconditionally.`,
        file,
      );
    }

    // After system_prompt_file, so the incompatibility check sees the resolved value.
    scenario.extensions = resolveExtensions(s.env, scenario.systemPromptFile !== undefined, id, file);

    if (s.reps !== undefined) {
      if (typeof s.reps !== "number" || !Number.isInteger(s.reps) || s.reps < 1) {
        throw new SpecError(`scenario \`${id}\` \`reps\` must be a positive integer`, file);
      }
      scenario.reps = s.reps;
    }
    if (s.pass_threshold !== undefined) {
      if (typeof s.pass_threshold !== "number" || s.pass_threshold < 0 || s.pass_threshold > 1) {
        throw new SpecError(`scenario \`${id}\` \`pass_threshold\` must be a number in [0, 1]`, file);
      }
      scenario.passThreshold = s.pass_threshold;
    }

    return scenario;
  });

  const effectiveCritical = [...new Set([...critical, ...scenarios.filter((scenario) => scenario.critical).map((scenario) => scenario.id)])];
  return { schema: 1, skill: o.skill, judge_persona: o.judge_persona, ship_bar, critical: effectiveCritical, scenarios };
}

/** Load + validate a specification.yaml from disk. */
export function loadSpec(file: string): Spec {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new SpecError(`cannot read spec file — ${(e as Error).message}`, file);
  }
  return parseSpec(text, file);
}
