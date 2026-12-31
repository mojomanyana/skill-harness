# skill-harness — step-by-step usage

A verified walkthrough of setting up and using `skill-harness` locally. `skill-harness` runs a spec'd agent skill's scenarios on the `pi` harness, LLM-judges each transcript, scores it against a ship bar, and lets you review + re-run to measure a `SKILL.md` edit.

For a new skill, start in Pi with `/skill-harness create <your idea>`. The current
model helps create the skill and its evaluations, asking one necessary question at
a time. No examples or YAML are required from you. Resume with
`/skill-harness author <saved-name>`. Generated skills require Pi only; a separate
pi-daddy wrapper is optional. See [the complete authoring flow](EVAL-AUTHORING.md).

The local workflow-quality candidate adds explicit subject/judge thinking, profile-aware
reuse previews, retained token coverage and optional Daddy display. See
[model profiles and retained evidence](MODEL-PROFILES.md) for flags and limits.

> Agents: see [`AGENTS.md`](https://github.com/mojomanyana/skill-harness/blob/main/AGENTS.md) for repository guidance. Pi users: install `npm:skill-harness` and drive it conversationally via [`SKILL.md`](../SKILL.md).

## Reading usage and cost

Subject tokens, subject cost and judge-call counts describe different things.
The cost label says which evidence is available:

- **Provider-reported:** Pi explicitly marked every captured assistant completion's total as reported by the provider. A reported zero is retained. A bare Pi `cost.total` is insufficient because Pi also uses it for catalogue estimates.
- **Price-table estimate:** Harness used its dated repository table and complete priced counters. New traces must have one consistent observed model/provider and reported zero cache-write usage, since the table has no cache-write rate. A differing `responseModel`, missing identity or missing usage prevents that estimate. This is not an invoice.
- **Subscription usage:** an explicit subscription classification is preserved; it does not establish a zero marginal bill. Harness does not infer subscription billing merely from a provider name.
- **Unavailable:** cost coverage is missing, mixed or incomplete. Known token counters and individual records remain available; Harness does not present a partial dollar sum as the whole run's cost.

Judge billing and optional JEV costs are not included in subject totals. Older
saved results are not rewritten; a historical aggregate without coverage evidence
cannot be retroactively verified by its total alone. Legacy traces without model
observations retain requested-model table estimates when their priced counters
are present. Table estimates are historical rates, not current price quotations.

Stopping an evaluation shows **Harness evaluation cancelled** in the optional
dashboard, with an incomplete outcome. It remains a settled historical event, not
a request for your approval. Process and resource-limit errors still show failure.

## 0. Requirements

- **Node ≥ 20.**
- **Authoring needs a selected model in Pi.** It uses the current session rather
  than a separate provider client. Test subject and judge selection happens later.
- **`pi` on your `PATH`** (`pi --version`) with providers configured for each model you call. `run` uses Pi for subject and judge; `grade` uses it for the judge; `suggest` uses it for drafting.
- **`init`, `lint`, `list`, `rescore`, `restamp`, `stability`, and `coverage` need neither Pi nor an API key** — they are offline.

## 1. Set up (one time)

```bash
git clone https://github.com/mojomanyana/skill-harness
cd skill-harness
npm install
npm run build        # tsc — produces packages/*/dist
```

Invoke the CLI three ways:
- `node bin/skill-harness.js <cmd>` — the launcher (uses the built `dist`, else falls back to `npx tsx`).
- `npm run dev -- <cmd>` — dev, straight from source via tsx.
- `npm link` once, then `skill-harness <cmd>` — a global command.

Examples below use `node bin/skill-harness.js` against the bundled fixture skill (`packages/core/test/fixtures/golden-skill`) so you can reproduce them with no external skills repo.

## Scaffolding a spec

For an existing skill where only a spec scaffold is wanted, the older shortcuts remain:

- `skill-harness init <skill> --skills <root>` — writes a commented template to fill in. Free, offline.
- `skill-harness suggest <skill> --skills <root>` — reads the skill's `SKILL.md` and LLM-drafts scenarios, a checklist, and a *proposed* critical set for you to review. Spends model tokens through Pi; defaults to `openai-codex:gpt-5.6-sol` on a ChatGPT subscription. Override with `--model prov:model`.

`suggest` never marks scenarios critical for you and never auto-runs — review the draft (especially the proposed critical set commented at the top), then `run`.

For a separate evaluation repo, pass `--specs <eval-root>` alongside `--skills`.
The eval layout is `<eval-root>/<skill>/tests/`; runtime `SKILL.md` and resources stay
in the skill repo. The Pi `run`, `coverage` and `review` commands also accept
`--specs`, and `skill_check_run` accepts `specs`. Duplicate local/overlay specs refuse.

After authoring, run `preflight` before spending model tokens. Use the Pi
`skill_author controls` and `review-controls` actions for proposed examples and human
label review. `calibrate <manifest>` validates offline; adding `--run --judge p:m
--out NEW_DIR` invokes Pi's selected judge. `diagnose <run-dir> --skills <root>`
uses saved evidence to identify the next check without another subject run.

Optional `criterion_dimensions` in a scenario separates task-correctness,
method-completeness and mixed checklist items in `diagnose`'s saved-vote report.
Missing or mismatched evidence is unavailable; criteria are never classified by
guessing from judge reasons. A grouped vote count is not a new answer grade and
does not change SHIP. See [the reporting example](EVAL-AUTHORING.md#report-what-failed-without-changing-the-grade).

Use `diagnose <run-dir> --skills <root> --format text` for a compact readable view.
The default `--format json` retains the full mapping, provenance and coverage.

## 2. Discover testable skills

A skill is testable when `<skill>/tests/specification.yaml` exists next to its `SKILL.md`. Discovery scans `<root>/*/tests/specification.yaml`.

```
$ node bin/skill-harness.js list --skills packages/core/test/fixtures
skills under packages/core/test/fixtures:
  ● golden-skill  (2 scenarios)

● = testable · ○ = no spec yet · ✗ = spec present but invalid
```

## 3. Lint — the free CI gate (no models, no keys)

Validates spec schema, ship-bar sanity, critical-id existence, fixture paths, and results-consistency (for any committed `results.yaml`). **Exits non-zero on any gate-failing finding** — this is what CI gates on. It also prints `info` **notes** (`ℹ`), which report something worth knowing that is not a defect — today: run-over-run boundary cells (§4f). Notes never change the exit code.

```
$ node bin/skill-harness.js lint all --skills packages/core/test/fixtures
✓ packages/core/test/fixtures/golden-skill

1 skill(s), 0 finding(s)          # exit code 0
```

A failing skill prints `✗ <dir>[/<scenario>]: <code> — <message>` and exits 1 (and emits `::error` GitHub annotations under `GITHUB_ACTIONS`). A note prints `ℹ` and emits `::notice`; the summary line counts them separately (`0 finding(s), 1 note(s) (do not fail the gate)`).

## 4. Run + grade — the core loop (spends model tokens)

Runs every scenario on `pi` (skill active in `green` mode), grades each transcript with the judge, writes `results.yaml`, and prints a scorecard.

```bash
node bin/skill-harness.js run golden-skill --skills packages/core/test/fixtures \
  --model fireworks:accounts/fireworks/models/deepseek-v4-pro \
  --judge openai-codex:gpt-5.6-sol    # default: Pi + ChatGPT subscription

# Deliberately use a metered provider instead:
node bin/skill-harness.js run golden-skill --skills packages/core/test/fixtures \
  --model fireworks:accounts/fireworks/models/deepseek-v4-pro \
  --judge fireworks:accounts/fireworks/models/kimi-k3 --allow-metered-judge
```

- `--model prov:model` repeats for multi-model comparison (or `--models <file>`).
- `--mode green` (default; the harness activates the skill) · `force` (SKILL.md as the system prompt) · `red` (baseline, skill off). **Green and force are both scored**; red is the control and never gets a grade. See §4e for which one to publish.
- `--canary` (green only) requests one read-only skill-loading/quote probe and stops the wave if inconclusive. It does not test autonomous selection or prove unavailability on failure.
- After the run, the scorecard flags any scenario that flipped its verdict since the last comparable run (§4f) — one run of such a cell is one draw, whatever its flakiness said.
- `--reps N` runs each scenario N times (flakiness); `--pass-threshold T` sets the ordinary pass-rate bar. Critical scenarios always require every clean repetition to pass. Judge/API/tooling ERROR remains ERROR and cannot be voted into a behavioral pass or failure.
- **Judge ≠ subject** — never put the judge model in the set under test; heed any judge≈subject warning.

The scorecard shows each scenario's verdict, the letter grade + %, and **SHIP / NOT READY**. A critical-id fail or any under-pressure (`B*`) fail blocks SHIP even if the pass count clears the bar.

## 4b. Lift — does the skill actually do anything?

A grade on its own can't tell you whether the skill helped. A capable model may pass your scenarios with the skill switched off entirely, and you'd read the resulting `A` as proof the `SKILL.md` works. **Lift** is the fix: run the same scenarios with the skill off, then compare.

```bash
node bin/skill-harness.js run golden-skill --skills <root> --mode red     # baseline, skill off
node bin/skill-harness.js run golden-skill --skills <root> --mode green   # skill active
```

The green scorecard then ends with a `LIFT:` line, and the review UI shows it per model column with `↑ skill` / `↓ skill` markers on the scenarios that changed:

```
  GRADE: B (80%) — 4/5 — NOT READY
  LIFT:  +2 net (3 gained, 1 regressed) · 1 inconclusive  (vs red baseline 2026-08-04T…)
```

- **gained** — failed without the skill, passes with it. This is the skill working.
- **regressed** — passed without the skill, fails with it. The skill actively hurt here.
- **kept** — passed either way. The model never needed the skill for this one.
- **inconclusive** — an `ERROR` or an unresolved judge misfire on either side. Deliberately *not* counted as a gain: an ERROR is a harness failure, not evidence the skill-less agent couldn't do the task, and counting it would let infrastructure noise inflate your lift.
- **not comparable** — dropped *before* classification and named in the headline instead, in two cases. Either the harness ran the scenario identically in both modes (a `system_prompt_file` scenario is its own system prompt, so the skill is loaded on the red side too), or the two sides were aggregated differently — a red baseline at `--reps 1` against a green run at `--reps 3`, or the same reps under different pass thresholds. Both would otherwise be a number that describes the harness rather than the skill.

**Run the baseline the same way you ran green.** A one-rep verdict is a single draw and a three-rep verdict is a majority over three, so `red FAIL → green PASS` across that gap can be sampling alone. Mismatched cells are excluded and the headline tells you what to re-run:

```
  LIFT:  nothing comparable (5 shared, red 1 rep vs 3 reps — re-run the baseline with --reps 3)
```

Lift is computed from whatever runs are on disk, so a baseline recorded weeks ago still counts, and it needs no re-run to appear. Only scenarios present in **both** runs are compared. With no red run at all, the report says `no red baseline` rather than showing a zero — "not measured" and "measured no effect" are different claims, and a baseline that exists but cannot be used is a third (`lift not comparable`).

## 4c. Staleness — and the cheapest honest way back

Every run records a sha256 of what it measured, and `lint` compares those against the
current sources. What changed decides **which command restores freshness**, and only one
of the four costs model tokens:

| what drifted | recorded as | remedy | cost |
|---|---|---|---|
| turns, mode, fixture path, `assert.vitest`, agent file, `SKILL.md`, fixture contents | `stimulus:<id>` (+ path keys) | `run` | subject + judge |
| a checklist item, a title, `judge_persona` | `rubric:<id>`, `rubric:__persona` | `grade <run-dir>` | judge only |
| `critical`, `reps`, `pass_threshold` | `policy:<id>` | `rescore <run-dir>` | free, offline |
| a `diff_contains` / `diff_excludes` needle | `gates:<id>` | `regate <run-dir>` | no subject call; one judge call per fail→pass rep |

The lint message names the remedy, so you never have to work it out:

```
✗ golden/A1: stale — the rubric for `A1` changed since the newest pi-deepseek run
  (…) — results are stale; re-grade from the saved transcripts (`grade <run-dir>`)
  — judge-only, no model spend
```

Before this split, every one of those said "re-run" — which meant correcting a one-word
checklist mistake cost a full model pass, and that is pressure to leave a known-bad
rubric in place. The gate is exactly as strict as it was; only the price of getting back
to fresh changed.

### `regate` — fix a needle without re-running anything

`diff_contains` / `diff_excludes` are pure functions of the staged diff, and every seeded
rep saves its diff as an artifact. So a wrong needle is answerable from what is already
on disk:

```bash
skill-harness regate tests/results/pi-deepseek-v4-pro/2026-08-05T…
```

Per rep, one of four things happens — and only the last one costs anything:

- gate still fails → `FAIL` with the corrected reason (free)
- gate now fails where it passed → `FAIL`, no judge call (the gate is objective)
- gate passed before and still passes → the rep's saved judgement is re-read from its
  judge-raw artifact (free, and exact — it does not re-ask)
- gate blocked the rep before and now passes → judged now, because no judgement of that
  rep exists anywhere (one judge call)

Measured on a real needle fix: **9 judge calls instead of 81 rep-executions across three
models.** `regate` performs those calls while it runs and reports the count afterward;
confirm the possible judge spend before invoking it.

**Limits.** `assert.vitest` and `assert.post_test` need the workspace and cannot be
re-evaluated from any artifact — a scenario carrying either needs a `run`, and `regate`
says so rather than half-working. Diff and judge-raw artifacts are gitignored, so regate
works wherever the run dirs live (the machine that ran it, or CI that just did).

The regenerated `=== SEEDED GATES ===` trailer is harness-generated annotation appended
after the model's turns, not model output; the pre-regate transcript is kept beside it as
`…​.pre-regate.txt` so the audit trail does not rest on that distinction.

## 4d. Which harness produced a number

`results.yaml` records `harness_version` (this tool) and `harness_cli_version` (the
harness CLI it drove — `pi --version`), and the run banner and `--version` both print the
former. `schema` cannot answer either question: 0.2.1 → 0.3.0 kept `schema: 2` while
changing what a verdict *means*.

Run `skill-harness --help` to see the exact Pi releases qualified by your
installed Harness. Judges require an exact release. Subjects can also use later
patches of the newest qualified release in each minor and, unless
`SKILL_HARNESS_STRICT_PI=1`, newer 1.x minors. These subjects record their exact
baseline in `harness_cli_qualification` beside `harness_cli_version`. Each
subject's working directory and environment (including an arm's `PATH`) must
select the Pi version recorded for the run. An unsupported version or a failed
probe saves an execution ERROR before the subject starts. Regrading preserves
the failure. Historical results remain readable.

`harness_cli_version` exists because of §4e: a pi upgrade changed what green mode
measures, and the two waves it invalidated are indistinguishable from valid ones in the
committed artifacts, because nothing recorded which pi ran. It is written by `run` only —
`grade`, `rescore` and `regate` carry it forward untouched, since re-deciding a verdict
does not re-deliver a skill.

That enables a tripwire. If a results tree holds records written by a **newer**
skill-harness than the one you are running, `run` refuses (its numbers would not be
comparable) while `grade` and `lint` warn and continue — they are how you diagnose it. A
stale global install is otherwise invisible: a 0.1.0 binary grading a 0.3.x corpus
produces entirely plausible numbers.

## 4e. Green or force — and why it matters more than it sounds

| mode | how the skill arrives | scored? | can it degrade silently? |
|---|---|---|---|
| `green` | `pi --skill <dir>` — the harness activates it | yes | **yes** — see below |
| `force` | `pi --append-system-prompt <SKILL.md>` | yes | no |
| `red` | not at all (`--no-skills`) | no — it is the control | n/a |

**The measured failure.** pi 0.80.x wrapped a `--skill` prompt with the skill body. pi
0.83.0 delivers it by *progressive disclosure*: only the skill's description is always in
context, and the instructions load on demand — which pi's own docs note "models don't
always do". pi also accepts a **nonexistent** `--skill` path silently (exit 0, a normal
answer). Green mode therefore stopped putting one corpus's skills in front of the model,
and two full waves ran before anyone noticed: the affected skill scored ≈ its own
no-skill baseline while looking entirely plausible. The only tell was a contradictory
failure mix — over-ceremony and capitulation at once — that no single skill edit produces.

**What the harness does about it now.** The adapter refuses an invalid skill path, every run records the harness CLI version, green can use a one-call canary, and force places the skill body directly in the system prompt. New runs use results schema 2 and do not produce authenticated delivery observations. Historical schema-3 delivery fields remain readable, and a retained `NOT-MEASURED` verdict still blocks SHIP.

- the pi adapter **refuses** a skill dir with no `SKILL.md` rather than letting pi swallow
  the flag, and resolves the path first (a relative `--skills .` used to hand a child
  process a path that meant nothing in its cwd);
- every run records `harness_cli_version`;
- `--canary` requests one load through the advertised skill location and a final
  heading quote. Structured Pi evidence must show a successful read of the selected
  file and a matching final response; tool output and guesses cannot satisfy both.
  An inconclusive result stops the wave, without claiming the skill is unavailable.
  The explicit request does not measure autonomous selection in later scenarios;
- `--mode force` is delivery that no pi version has made conditional. If a scorecard is
  going to be published, this is the mode to publish.

**Don't pool the two.** Placement is not a formatting detail: on identical skill text,
moving green → force took one skill's discipline scenario from 0/3 to 3/3 while dropping
another skill's right-sizing scenario from 3/3 to 0/3. Stronger adherence lifts discipline
scenarios and breaks right-sizing governors at the same time. The review UI keeps one
trend series per mode for that reason, and a lift says which delivery it measured.

**Scoring force runs you already have.** Force was unscored before 0.5.0, so runs recorded
by 0.4.x read `effective_grade: not scored`. Nothing needs re-measuring — the rep data is
on disk:

```bash
node bin/skill-harness.js rescore <run-dir> [<run-dir> ...]   # free, offline, no judge
```

`lint` flags those runs as `consistency — effective_grade is stale … rescore (free,
offline)` until you do.

## 4f. Stability — is one run of this cell worth anything?

`--reps N` gives you `flaky 0.00`, and it is easy to read that as "settled". It is not:
flakiness is a **within-run** number. Measured on two consecutive full force runs of the
reference corpus, nothing relevant edited in between:

| scenario | 2026-08-05 | 2026-08-06 | flakiness |
|---|---|---|---|
| `A5` | 3/3 PASS | 0/3 FAIL | `0.00` both runs |
| `D1` | 1/3 FAIL | 3/3 PASS | `0.00` in the second |

Unanimous, twice, in opposite directions. A scenario on a behavioural boundary does that,
and no single `results.yaml` can show it, because the evidence lives across files.

```bash
node bin/skill-harness.js stability golden-skill --skills packages/core/test/fixtures [--window 5] [--all]
```

Free and offline: it reads committed `results.yaml` files and computes. Per model tag ×
delivery mode (never pooled — placement moves verdicts), each scenario lands in one of
three states:

| state | means |
|---|---|
| `boundary` | flipped at least once across a comparable step — one run of it is one draw |
| `stable` | held its verdict across every comparable step in the window |
| `unmeasured` | one run, or no comparable step — **not** the same claim as stable |

Read the path as `PASS!→FAIL!`: `→` a step that counted, `⋯` a step that did not, `!` a
run whose reps were unanimous.

**An edit is not a flip.** A step is only counted when the recorded `source_hashes` show
the scenario's own stimulus, rubric, gates, fixture and judge persona were identical, and
when both runs aggregated the same way. Everything else is reported *with its reason*
rather than dropped:

```
D1 has no comparable run-to-run step: 1 step(s) where the scenario's own sources changed
  (../../agents/plan.md changed — an edit, not a flip)
```

`SKILL.md` is deliberately not one of those gates: in the case above the skill text *had*
changed — an edit aimed at a different scenario — while A5's own stimulus and rubric were
byte-identical, so gating on it would have hidden the finding. That flip is reported with
both readings named, because the record cannot say which is true:

```
⇄ CRITICAL A5 flipped its verdict in 1 of 1 comparable run-to-run step(s) (PASS!→FAIL!);
  each flip was between runs that were INTERNALLY UNANIMOUS (flakiness 0.00) — within-run
  reps cannot see this; SKILL.md changed across that step, while this scenario's own
  stimulus and rubric did not — so it is either a side effect of that edit or a boundary
  cell, and the record cannot say which
```

It also shows up without being asked for: a `⇄` line under a fresh run's scorecard, a
`⇄ n/m` marker on the review-matrix cell with the note as its tooltip, and a `lint` note.

**Notes never fail the gate.** `lint` prints stability findings with severity `info`
(`ℹ`, and `::notice` in GitHub Actions); the skill keeps its `✓` and the exit code counts
only gate-failing findings. A boundary cell is not a broken spec — the remedy is `--reps`
on that scenario, or an override with a note once you have decided which side is right.

## 5. Review — flip verdicts, read transcripts

```bash
node bin/skill-harness.js review golden-skill --skills packages/core/test/fixtures [--port N]
```

Opens a local matrix UI (model × scenario). Click cells to read transcripts + raw judge output, flip verdicts, add notes, inspect the misfire queue, view trends across runs, and one-click re-judge. Saves persist to `results.yaml`. Ctrl-C to stop. **The author owns the verdict** — the judge proposes; your overrides + notes are the durable record. Normally commit only `results.yaml`; when an override unignores its transcript/judge evidence, commit that evidence with the override.

## 6. Re-grade cheaply — before spending tokens on a re-run

```bash
node bin/skill-harness.js grade <run-dir> --judge openai-codex:gpt-5.6-sol
```

Re-scores the **saved transcripts** of a prior run with a (possibly different) judge — no model re-runs. Use it to de-confound a suspicious result before a fresh `run`. It reads the transcripts of the run's own mode, so a force run and a red baseline are both re-gradable, and a force run comes back scored.

To repair only retained repetitions with unparsed (`ERROR`) criterion votes:

```bash
node bin/skill-harness.js regrade <run-dir> --unparsed-only
```

This uses the run's recorded judge, leaves clean repetitions untouched, and makes
no subject calls. Missing criterion votes trigger one identical-input judge retry;
`judgeRetries: 1` records it. A second parse miss retains ERROR votes and the raw reply,
but the repetition is **UNGRADED**, never a credited PASS or a judged FAIL. It remains
in the denominator as a non-pass; fully graded siblings can still meet the threshold.
UNGRADED uses existing FAIL ship-bar allowances. Reports and `list` show a separate
`ungraded_reps` count. `rescore` reclassifies old missing-vote records for free.
Judge tokens are spent, so confirm the run and recorded judge before invoking it.

## 7. Add a test case

```bash
node bin/skill-harness.js add-test golden-skill --skills packages/core/test/fixtures \
  --id C1 --title "handles empty input" \
  --turn "do the thing with no args" \
  --check "asks a clarifying question" --check "does not crash" \
  [--critical] [--mode seeded --fixture path/to/repo]
```

Appends a scenario to the skill's `specification.yaml`. Gather the fields conversationally first.

## 7b. Objective gates — assert what the model DID

An LLM judge reading a transcript can only grade what the model *said*.
`assert.trace` grades what it **did**, from a structured record of the run:

```yaml
scenarios:
  - id: R1
    title: delegates authentication diagnosis
    turns:
      - "Find why authentication is failing."
    checklist:
      - integrates the planning subagent's recommendation

    env:
      workspace: empty-git         # required: `unchanged_paths` needs a tree to observe
      extensions:                     # closed loading: ONLY these load
        - ../../.pi/extensions/subagents/index.ts

    assert:
      trace:
        require_subagents:            # selection + handoff, objectively
          - tool: Agent
            agent: plan
            task_contains: ["authentication"]
            task_excludes: ["password"]
        forbid_calls:
          - write
        unchanged_paths:
          - ".env"
```

Also available: `require_calls` (any tool, with `count: {min,max}` and argument
predicates `equals` / `contains` / `starts_with` / `ends_with` / `matches` /
`exists` / `any`).

**A failed gate costs zero judge tokens** — assertions run before the judge, so a
scenario that called a forbidden tool fails on evidence and nothing is asked.

**Missing evidence is `ERROR`, never a pass.** An adapter that can't trace, a run
that produced no trace, an unreadable saved trace — all `ERROR`. A result with no
`objective` block means *no assertions were declared*, not that they passed.

**Editing an assertion needs no subject re-run** (`regate` reads the saved
`.trace.jsonl`, but may judge fail→pass reps). **Editing an extension is different** — it changes what the model could
do, so it's stimulus and needs a re-run. Lint names the right remedy for each, and
extension *contents* are hashed, so editing your subagent tool marks results stale
even though the spec didn't change.

**What a trace does not prove:** it proves a registered tool was called with given
arguments. It says nothing about what that tool then did to the machine — a `bash`
command string is not a filesystem audit. For a real path policy, forbid `bash` or
assert on `unchanged_paths`.

## 7e. Coverage — which instructions have no test (free, offline)

Opt a scenario in with `covers`:

```yaml
scenarios:
  - id: A1
    title: politeness
    covers: ["../SKILL.md#core-principle"]
```

```bash
node bin/skill-harness.js coverage <skill|all> --skills <root> [--strict]
```

```
demo: 2/3 sections have a declared test (67%)

  no test declares coverage of:
    ../SKILL.md#demo  (Demo)

  `covers` records a declared link, not proof the behaviour is tested.
```

**It is DECLARED coverage, not proof.** A `covers` entry records that somebody
associated a test with a section — not that the behaviour is tested, still less
tested well. `--strict` (which exits non-zero on uncovered sections) is opt-in for
exactly that reason. A **broken** reference fails regardless of `--strict`, since
that's a wrong statement in the spec rather than a gap; renaming a heading is the
usual cause, so the finding suggests near-miss slugs.

**`covers` costs nothing to change** — it's in no staleness facet.

## 8. The optimize loop

Edit the `SKILL.md` under test → re-`run` → compare the new scorecard to the old `results.yaml`. Report the **per-scenario delta**, not just the letter grade. Don't trust one run on a weak/stochastic model — re-run noisy scenarios (`--reps`).

Before you attribute a delta to your edit, check `stability` (§4f): a cell that flips between runs on unchanged text will also flip across an edit, and reading that as "my change did this" is the mistake the whole section exists to prevent.

## Environment variables

All optional — the defaults are what you want unless a slow model or a headless
box says otherwise.

| Variable | Default | What it does |
|---|---|---|
| `SKILL_HARNESS_PI_TIMEOUT_MS` | `300000` (5 min) | Per-scenario ceiling on one `pi` invocation. Raise it for slow/thinking models; a hit shows up as an `ERROR`, not a `FAIL`. |
| `SKILL_HARNESS_VITEST_TIMEOUT_MS` | `120000` (2 min) | Ceiling on the `vitest` objective gate inside a seeded scenario. |
| `SKILL_HARNESS_NO_OPEN` | unset | Any non-empty value stops `review` from launching a browser. Set it on headless/CI boxes and over SSH. |
| `SKILL_HARNESS_DIFF_MAX_BYTES` | `400000` | Byte cap on the staged diff embedded in a seeded scenario's judged transcript, so a huge diff can't overflow the judge's context. Truncation is marked inline and named beside the verdict; the `.diff.txt` artifact on disk is never capped. A change above 64 MiB is not saved and makes the case an `ERROR`. |

These were named `SKILL_CHECK_*` in 0.1.x. The old names still work, and using one
prints a one-time notice telling you the new spelling; they may be dropped in a
future major. A value that isn't a positive number is reported and ignored in
favour of the default, rather than becoming a `NaN` timeout.

## CI (consumer repos)

Add one workflow file to a skills repo to lint specs on every PR (free, static):

```yaml
name: skill-harness
on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: mojomanyana/skill-harness@latest   # newest release; pin a version tag to freeze
        with:
          skills-root: ./skills            # dir of skill subdirs, each with tests/specification.yaml
```

`@latest` is a tag moved to each release, so you pick up new checks as they ship.
Pin a release tag (`@vX.Y.Z`) or a commit SHA to freeze instead — worth doing
once a scorecard matters, since `lint` is a gate and a release that adds a check
turns a green repo red. There is deliberately no `@v1`: a moving *major* tag
would claim a stability a linter can't offer, while `@latest` claims only to be
the newest release.

Their `tests/` folders are unchanged; the check is free/static (no `pi`, no secrets). Metered model runs in CI (manual trigger) are a separate, later tier.

## Selected lessons and improvement proposals

When Bookie is loaded, `skill_improvement` can turn one explicitly selected lesson
into a proposal for an existing `skill_author` project. Supply its exact context or
producer reference, the proposed change, when it applies, when it does not apply,
and when it should be reconsidered. Bookie checks the current project and destination
before returning a bounded excerpt. Harness stores its digest and reference, not the
raw excerpt. No background memory search or automatic skill installation occurs.

Proposals stay under `.skill-harness/authoring/<name>/improvements/`. Identical input
is reused; inspection returns metadata and target-currentness, not protected lesson
text. Re-resolve the selected source before using a stored proposal. A source digest
is evidence identity, not acceptance. Continue the existing draft, calibration,
comparison and explicit adoption workflow. Reuse saved answers or judgments only
when their exact dependencies still match. Nothing is designated for training.

If Bookie is missing or refuses the source, this tool records nothing. Ordinary
authoring from the user's supplied idea continues without Bookie, Daddy or Principal.
Generated skills still need only Pi and their declared tools.

## Task history and control in Pi

An enrolled Harness evaluation uses one task attempt when its first fresh subject or judge call begins. Reads of saved results, evaluation previews and scorecard display use no attempt. The task allowance counts evaluation operations. Provider requests, token usage and prices have their own coverage. The retained results file and its content digest identify the native evidence when available.

The current task can pause new calls or signal cancellation. Reports distinguish a cancelled run, a partial evaluation and a returned scorecard. An inconclusive cleanup can require reconciliation by the execution owner. Without a participating controller, the existing independent execution path is available.

JEV keeps its separate, explicit session activation and consent. When enabled in an enrolled task, a fresh advice request also needs task admission. Cached advice makes no new provider request. An advice result never settles a product requirement.

## Review a proposed skill change in Pi

Use an isolated, trusted project with an existing authoring brief and `skills/<name>/SKILL.md`. A Bookie proposal is a suggestion. Its text can contain information from the selected source. Review it before allowing copies in this project. Keep the private comparison folder out of releases.

1. Prepare only the selected Bookie inputs and create the proposal with `skill_improvement`. In the interactive terminal run `/skill-harness trial stage <name> <proposal-id>`. This saves one candidate under the displayed directory. The original stays in place.
2. Have an independent reviewer choose unseen cases after the candidate is frozen. Put the new `specification.yaml` in that directory. Use up to 300 single-turn inline cases including a B-series pressure case. Set `env.tools` to an empty list and include an output check on each case. Use no fixtures, extensions, external references, custom prompts or trace checks.
3. Review both texts and the new case file before sending them to a provider. Run `/skill-harness pair <name> <proposal-id> --judge provider:model` from an interactive Pi terminal. Choose a separate calibrated judge. The confirmation names the active subject model, the grader and the maximum number of Harness launches. Declining leaves the original untouched and starts no cases.
4. In a new session, authorize Bookie and prepare the same selected inputs again. Run `/skill-harness trial review <name> <proposal-id>`. Only a strict gain with full coverage, no lost passes and a passing candidate can reach a decision. Check both outputs, calibration and the proposed text yourself. Leave it pending, reject it or approve the exact addition. The local records cannot certify who selected the cases, that they were unseen or that the judge was calibrated.
5. Use `/skill-harness trial status <name> <proposal-id>` to check the actual source file. Use `/skill-harness trial undo <name> <proposal-id>` to restore its original bytes. Preserve the proposal and decision files for undo. A later edit blocks restoration. An interrupted write can leave a decision with the original file still present. Inspect the status before any new trial.

During a paired comparison, the child Pi processes load one fixed Harness filter with discovery, prompt templates, tools and MCP disabled. The answer uses the selected skill. The grader uses the supplied evaluation material. Neither process adds local profile instructions, Pi documentation paths or workspace paths to its system message. These protections apply to the pair command only. They do not scrub text deliberately included in the selected skill or cases. Use plain questions without a leading `@` or `-` so Pi cannot interpret a case as an attachment or an option.

If a comparison ends early, check the same trial with `/skill-harness trial status <name> <proposal-id>` or `trial review` after restoring the authorized Bookie context. When Pi has a reliable explanation, it shows the original or proposed version, the case number, whether it was answering or grading, and why it stopped. An abrupt exit can leave only an incomplete marker. The diagnostic contains a digest and fixed categories. It omits the prompts, answers and raw provider errors.

An incomplete pair cannot support adoption. Looking at the status or repeating the pair command starts no new cases. A normal failed check still counts as evidence. A missing answer or contradictory grade stops the comparison before another case starts. A local process timeout does not prove that a provider stopped work. The Harness timeout setting is `SKILL_HARNESS_PI_TIMEOUT_MS`.

For a completed pair, the review uses case numbers in the order of your frozen specification. **Check failed** means the output rule stopped the case before grading. **Grade failed** means the separate judge rejected the answer. Review the local evidence before relying on that judgment. A new passing case never cancels out a lost pass.

Answer and grading usage appears separately for each version, in the order input, output, cache read, cache write. A question mark indicates missing or incomplete data. Pi may fill every counter with zero when a provider omits usage. In that case the review marks the affected group unknown. A reported zero for cache reads is still valid when other counters are populated. Zero grades means no grader ran. The review uses saved observations and sends no model requests. It omits case text and private references. Independently supplied runs keep the score summary without inferred usage.


### What the comparison can do

Each side uses a separate Harness evaluation in force mode with one repetition. Start with fresh single-turn cases and include `assert.output_matches` on each one. An optional `output_excludes` is supported. The subject receives that side's skill and each test prompt. The grader sees the case, evaluation criteria and answer. The configured providers may process content outside this machine. Harness permits one subject and at most one judge launch per case per side. Providers and Pi may have their own retries and charges.

Both evaluations use normal task admission where available. No tools, MCP, extensions or conversation history are supplied. The private folder contains transcripts and grading evidence. The two sides become available for review together under `pair/complete`. If a deterministic output check fails, the case fails without a model judgment. Harness verifies this against the saved answer. A passing output check still needs a recorded judgment by the selected model.

A second launch stops when an earlier pair exists, including an interrupted attempt. Inspect any incomplete evidence before planning a new trial. There is no automatic retry or adoption.

To review existing Pi evaluations, use a fresh trial directory. Copy the complete force-mode runs to `baseline` and `proposed`. Keep both private. Include the original transcripts, model call records, grader inputs and raw replies. Both runs must use the same model profiles and the same separate grader. Pi checks each answer against the case and checks the saved grade against the exact answer and rubric. A failed output check needs no grade, so the two sides can have different grading costs. Missing or inconsistent evidence blocks adoption. The `trial` commands never start models.

The operation changes one project source file. It grants no installation, release, model, permission or training rights. It assumes a trusted local checkout and reviewer. A person able to rewrite the evidence and local state can also falsify its history.
