import type { ExecutionTraceV1, ModelRef, RunMode, ProcessObservation } from "@skill-harness/core";
import { BoundedCapture, EndsCapture, ProcessOutputLimitError, runProcess, parseTrace, providerFailureFromJsonLine } from "@skill-harness/core";

/**
 * Run `pi --mode json` and build an execution trace, **streaming**.
 *
 * The streaming is not an optimization, it is the requirement. pi's
 * `message_update` events re-send the entire accumulated message on every delta,
 * so stdout is quadratic in the answer's length — a trivial three-tool-call run
 * measured **52 MB** of stdout wrapping 12 KB of terminal events. Buffering that
 * into a string (which is what the shared `exec()` helper does) would exhaust
 * memory partway through a long wave, taking the whole run with it.
 *
 * The lifecycle is shared with `exec()`, but capture is streaming. Quadratic events are
 * dropped as each line arrives, so the giant ones are never retained; the
 * remainder is bounded by both bytes and record count. Oversized lines or retained
 * evidence terminate the owned process and report an infrastructure error, which
 * ends the whole evaluation. So these bounds are far above a long run with many
 * pictures: only a program that never stops printing meets them.
 */
const MAX_LINE_BYTES = 256 * 1024 * 1024;
const MAX_RETAINED_BYTES = 256 * 1024 * 1024;
/** About a hundred thousand tool calls in one turn. */
const MAX_RECORDS = 1_000_000;
/** What only passes by costs no memory, and the time limit ends it. */
const MAX_STREAM_BYTES = 64 * 1024 * 1024 * 1024;

/**
 * The two quadratic event types, matched at the head of the object where pi
 * emits `type`. Line-anchored so a value inside the payload cannot masquerade as
 * the event kind.
 */
export const SKIPPED_TYPE_RE = /^\s*\{\s*"type"\s*:\s*"(?:message_update|tool_execution_update)"/;

/**
 * Of these events a trace uses nothing but the kind. `turn_end` and `agent_end`
 * repeat every message of the run, pictures included.
 */
const KIND_ONLY_RE = /^\s*\{\s*"type"\s*:\s*"(agent_start|turn_start|message_start|turn_end|agent_end)"/;

export interface PiJsonRunOptions {
  args: string[];
  /** Text for Pi's standard input: a message that is too long for an argument. */
  stdin?: string;
  cwd: string;
  timeoutMs: number;
  piVersion: string | null;
  subject: ModelRef;
  scenarioId: string;
  mode: RunMode;
  rep: number;
  turn: number;
  changedPaths?: string[];
  homeDir?: string;
  /**
   * Extra env for the subject process, from the arm. `spawn` treats `undefined`
   * as "inherit", so the control arm (which never sets this) is unaffected.
   */
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  maxLineBytes?: number;
  maxRetainedBytes?: number;
  maxRecords?: number;
  maxOutputBytes?: number;
}

export interface PiJsonRunResult {
  trace: ExecutionTraceV1;
  isComplete: boolean;
  malformedLines: number;
  code: number | null;
  stderr: string;
  /**
   * Set when a line on the stream carried a provider-side failure diagnostic
   * (auth, transport) rather than the model answering badly. `runStructured`
   * collects this across turns; `run.ts` turns it into ERROR — never a model
   * verdict.
   */
  providerFailure: string | null;
  observation?: ProcessObservation;
}

/** So much of the start and of the end of stderr is kept: enough to diagnose, bounded so a loop cannot blow up. */
const STDERR_BYTES_EACH = 64 * 1024;

function isJson(line: string): boolean {
  try { JSON.parse(line); return true; } catch { return false; }
}

export async function runPiJson(opts: PiJsonRunOptions): Promise<PiJsonRunResult> {
  const kept: string[] = [];
  const stderr = new EndsCapture(STDERR_BYTES_EACH, "error output");
  const maxLine = opts.maxLineBytes ?? MAX_LINE_BYTES;
  const maxRetained = opts.maxRetainedBytes ?? MAX_RETAINED_BYTES;
  const maxRecords = opts.maxRecords ?? MAX_RECORDS;
  for (const limit of [maxLine, maxRetained, maxRecords])
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid Pi capture limit");
  let retainedBytes = 0;
  let providerFailure: string | null = null;
  const keep = (line: string) => {
    const size = Buffer.byteLength(line, "utf8");
    if (retainedBytes + size > maxRetained || kept.length >= maxRecords)
      throw new ProcessOutputLimitError(`Pi retained JSON evidence limit exceeded: one turn gave more than ${maxRetained} bytes or ${maxRecords} events, so Pi was stopped. Split the scenario into smaller ones.`);
    kept.push(line); retainedBytes += size;
  };
  const acceptLine = (line: string) => {
    // Prefilter before the full parse: the events skipped here are both the
    // overwhelming majority of lines and by far the largest.
    //
    // Anchored on the `type` field, NOT a substring of the whole line. A raw
    // `line.includes('"message_update"')` also matched any event whose
    // ARGUMENTS contained that text — so a `tool_execution_start` for, say,
    // `grep '"message_update"' logs/` was dropped before parsing, and a
    // dropped start means the call never enters the trace at all. A
    // `forbid_calls` gate on that tool then passed for want of the evidence.
    if (!line.trim()) return;
    if (SKIPPED_TYPE_RE.test(line)) {
      // Validate but never retain the quadratic payload. Otherwise a malformed
      // update could disappear and make an incomplete capture look successful.
      let event: { type: string };
      try { event = JSON.parse(line) as { type: string }; }
      catch {
        keep("null"); // one parser-owned malformed-record error per bad line
        return;
      }
      // A late update invalidates an earlier final/settlement. Consecutive
      // updates need only one small state marker, not their accumulated text.
      if (event.type === "message_update" && kept.at(-1) !== '{"type":"message_update"}')
        keep('{"type":"message_update"}');
      return;
    }
    const kind = KIND_ONLY_RE.exec(line)?.[1];
    // The line is still read as a whole: a damaged one must stay visible as damaged.
    keep(kind && isJson(line) ? `{"type":"${kind}"}` : line);
    if (providerFailure === null) providerFailure = providerFailureFromJsonLine(line);
  };
  // Frame bytes at LF, so split UTF-8 and legal Unicode separators stay intact.
  // Enforce the bound before decoding or parsing an unterminated giant line.
  let pending = new BoundedCapture(maxLine);
  const append = (chunk: Buffer) => {
    pending.push(chunk);
    if (pending.truncated)
      throw new ProcessOutputLimitError(`Pi JSON line byte limit exceeded: one event has more than ${maxLine} bytes, so Pi was stopped. Let the scenario read smaller files.`);
  };
  const flush = () => {
    if (pending.bytes) acceptLine(pending.text());
    pending = new BoundedCapture(maxLine);
  };
  const result = await runProcess("pi", opts.args, { cwd: opts.cwd, env: opts.env, stdin: opts.stdin,
    timeoutMs: opts.timeoutMs, signal: opts.signal, maxOutputBytes: opts.maxOutputBytes ?? MAX_STREAM_BYTES,
    onStdout(chunk) {
      let start = 0, end: number;
      while ((end = chunk.indexOf(10, start)) >= 0) {
        append(chunk.subarray(start, end)); flush(); start = end + 1;
      }
      if (start < chunk.length) append(chunk.subarray(start));
    },
    onStderr(chunk) { stderr.push(chunk); },
    onStdoutEnd: flush,
  });
  if (result.error) {
    if (result.observation.reason === "timeout") throw new Error(`pi --mode json timed out after ${opts.timeoutMs}ms`);
    throw result.error;
  }
  const parsed = parseTrace(kept, {
    piVersion: opts.piVersion,
    subject: opts.subject,
    scenarioId: opts.scenarioId,
    mode: opts.mode,
    rep: opts.rep,
    turn: opts.turn,
    changedPaths: opts.changedPaths,
    homeDir: opts.homeDir,
  });
  return { ...parsed, code: result.code, stderr: stderr.text(), providerFailure, observation: result.observation };
}
