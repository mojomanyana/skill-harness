import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertJudgeAllowed, judgeResemblesSubject, matchesTrialCall, parseModelRef, piQualification, planSkillPair,
  ProcessControlError, runSkillModel, summarizeRun, withProcessScope, writtenResultsDigest,
  hasEmptyAssistantTurn, skillPairNotice, withProcessObserver, type SkillPairStop, type HarnessAdapter,
} from "@skill-harness/core";
import { getAdapter } from "@skill-harness/adapters";
import type { CmdCtx } from "./commands.js";
import type { HarnessDashboard } from "./dashboard.js";
import { withEvaluationGuard } from "./runner.js";
import { taskEvaluationAdapter } from "./task-evaluation.js";

type Plan = ReturnType<typeof planSkillPair>;
function check(valid: unknown): asserts valid {
  if (!valid) throw new ProcessControlError("aborted", "Comparison no longer available");
}

class PairStopped extends ProcessControlError {
  constructor(readonly detail: SkillPairStop) { super("aborted", "Comparison stopped before completion"); }
}

// Only an explicit terminal request can spend attempts. No model or provider
// is selected by the proposal, its source, the case file or an earlier run.
export async function runPair(ctx: CmdCtx, dashboard: HarnessDashboard, judgeToken: string,
  refresh: () => Promise<Plan>, signal: AbortSignal, pi: HarnessAdapter = getAdapter("pi")) {
  const token = ctx.model?.provider + ":" + ctx.model?.id;
  const model = parseModelRef(token), judge = parseModelRef(judgeToken);
  assertJudgeAllowed(judge, { source: "pair judge" });
  check(ctx.model && !judgeResemblesSubject(judge, model) && model.model !== judge.model &&
    pi.name === "pi" && pi.runStructured && pi.judgeStructured && pi.version);
  function profile() {
    return JSON.stringify([model, judge].map(m => {
      check(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(m.provider) && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(m.model));
      const found = ctx.modelRegistry?.find?.(m.provider, m.model);
      check(found && found.id === m.model && found.provider === m.provider);
      return [m.provider, m.model, found.api, found.baseUrl];
    }));
  }
  const selected = profile();
  const plan = await refresh();
  const { directory, spec, specPath } = plan;
  const root = join(directory, "pair"), pending = join(root, "pending");
  const vacant = () => ["baseline", "proposed", "pair"].every(p => !existsSync(join(directory, p)));
  if (!vacant()) return ctx.ui.notify(existsSync(pending) ? skillPairNotice(plan) :
    "Comparison already present or interrupted. Inspect its files before another run.", "warning");
  const version = await pi.version();
  if (piQualification(version).status !== "exact")
    return ctx.ui.notify("This Pi version cannot grade paired results. No cases started.", "warning");
  const live = async () => {
    const p = await refresh().catch(() => { throw new ProcessControlError("aborted", "Comparison inputs changed"); });
    check(!signal.aborted && p.key === plan.key && p.directory === directory && selected === profile() &&
      token === ctx.model?.provider + ":" + ctx.model?.id);
  };
  await live();
  const n = spec.scenarios.length;
  if (await ctx.ui.confirm?.("Compare both versions of " + spec.skill + " once?",
    "Use " + token + " for the skill and " + judgeToken + " for grading.\n" +
    n + " cases per version. Two evaluation attempts, at most " + (4*n) + " model launches in Harness. " +
    "Providers may charge or retry. Check the private case file and both skill texts first. " +
    "The configured providers receive test inputs and outputs. Results stay in this project's trial folder. " +
    "A built-in filter removes automatic Pi profile instructions and folder paths from both system messages. " +
    "Check the selected text itself for private information. No tools, adoption or automatic repeat.\n" + specPath) !== true) return;

  await withEvaluationGuard(async () => withProcessScope({ signal }, async () => {
    await live();
    check(vacant());
    // Exclusive creation prevents a second window or restart from replaying
    // an uncertain billable run. Publish the pair to review in one rename.
    mkdirSync(root, {mode: 0o700});
    mkdirSync(pending, {mode: 0o700});
    for (const side of ["baseline","proposed"] as const) {
      await live();
      const seen = new Set<string>();
      let judgeOpen = false;
      let position = 0;
      let role: SkillPairStop["role"] = "answer";
      const stop = (cause: SkillPairStop["cause"]): never => {
        throw new PairStopped({ side, position, role, cause });
      };
      // Only structured process facts may explain a failure. A thrown message
      // can contain stderr, credentials, local paths or the entire prompt.
      async function guarded<T>(work: () => Promise<T>): Promise<T> {
        let cause: SkillPairStop["cause"] = "unknown";
        try {
          return await withProcessObserver(({ reason }) => {
            if (reason === "timeout") cause = "timeout";
            if (reason === "resource-limit") cause = "capacity";
            if (reason === "output-limit") cause = "output";
          }, work);
        } catch (error) {
          if (signal.aborted || error instanceof PairStopped ||
              (cause === "unknown" && error instanceof ProcessControlError)) throw error;
          return stop(cause);
        }
      }
      const forbidden = async (): Promise<never> => { throw new ProcessControlError("aborted", "Unexpected evaluation call"); };
      const adapter: HarnessAdapter = {
        name: pi.name, available: () => pi.available(), run: forbidden, judge: forbidden,
        version: async () => { check(await pi.version!() === version); return version; },
        async runStructured(req) {
          await live();
          check(req.scenarioId && !seen.has(req.scenarioId) && seen.size < n && req.tools?.length === 0 &&
            !req.extensions?.length && !req.systemPromptFile && req.turns.length === 1 &&
            req.expectedPiVersion === version && req.mode === "force" && req.skillDir === plan[side]);
          seen.add(req.scenarioId);
          const result = await pi.runStructured!({ ...req, trialContext: true });
          const trace = result.traces[0];
          if (result.providerFailure) stop("provider");
          if (trace?.final_status === "truncated" || trace?.final_status === "aborted") stop(trace.final_status);
          if (result.executionFailure || result.traces.length !== 1 || trace?.final_status !== "complete") stop("delivery");
          if (!matchesTrialCall(trace.call, model)) stop("profile");
          if (!trace.final_text.trim() || hasEmptyAssistantTurn(result.transcript)) stop("empty");
          judgeOpen = true;
          return result;
        },
        async judgeStructured(req) {
          if (!judgeOpen) stop("invalid"); // An invalid grade must not trigger a second call.
          judgeOpen = false;
          check(await pi.version!() === version);
          await live();
          const vote = await pi.judgeStructured!({ ...req, trialContext: true });
          if (vote.observation?.status !== "complete") stop("delivery");
          if (!matchesTrialCall(vote.observation, judge)) stop("profile");
          return vote;
        },
      };
      // Observe outside task accounting, so an uncertain dispatch stays
      // uncertain even when the pair turns an exception into a safe stop.
      const controlled = taskEvaluationAdapter(adapter);
      const result = await dashboard.run(ctx, () => runSkillModel({
        spec, specPath, skillDir: plan[side], testsDir: join(root, side, "tests"),
        adapter: {
          ...controlled,
          runStructured(req) {
            role = "answer";
            position = spec.scenarios.findIndex(s => s.id === req.scenarioId) + 1;
            check(position > 0);
            return guarded(() => controlled.runStructured!(req));
          },
          judgeStructured(req) {
            role = "grade";
            return guarded(() => controlled.judgeStructured!(req));
          },
        },
        onRepSettled(result) {
          if (result.suspect) stop("suspect");
          if (result.verdict !== "PASS" && result.verdict !== "FAIL") stop(role === "grade" ? "invalid" : "delivery");
        },
        model, modelToken: token, judge, mode: "force",
        timestamp: new Date().toISOString(), structured: true, concurrency: 1, reps: 1,
      }), s => summarizeRun(s.results), {digest: s => writtenResultsDigest(s.results)});
      await live();
      check(seen.size === n && result.results.scenarios.length === n && result.results.scenarios.every(r =>
        !r.suspect && ["FAIL","PASS"].includes(r.judge_verdict) && ["FAIL","PASS"].includes(r.objective?.status ?? "")));
      renameSync(result.runDir, join(pending, side));
    }
    await live();
    writeFileSync(join(pending, "inputs"), plan.key, { flag: "wx", mode: 0o600 });
    renameSync(pending, join(root, "complete"));
    ctx.ui.notify("Both evaluations are saved. Review the evidence separately. Original skill unchanged.");
  })).catch(async error => {
    if (!(error instanceof PairStopped) || signal.aborted) throw error;
    await live();
    ctx.ui.notify(skillPairNotice(plan, error.detail), "warning");
  });
}
