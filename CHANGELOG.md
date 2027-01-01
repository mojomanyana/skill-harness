# Changelog

## 1.3.0-v4.3 - 2026-12-31

### Evaluations

- Long texts reach the tested model and the judge whole. A prompt or a skill that does not fit on a command line goes through standard input or a file.
- The judge gets a list of up to 1,000 tool calls (before: 32), 4 MiB of reference text (before: 64 KiB) and 400,000 bytes of a code change (before: 64,000). Of very long test output it reads both ends.
- When the judge saw only a part of a run, the result says so beside the verdict, also when the scenario passed. You see it in the scorecard, after `grade` and `regate`, and on the review page.
- Tests of a model's code that hang or print without end, and a change above 64 MiB, cost the verdict of that one case. Its answer stays saved. Before, it could end the whole evaluation.
- `grade` keeps the FAIL or ERROR of a case whose own checks (`assert`) failed or could not run, and does not ask the judge about it. Before, a PASS of the judge could replace it and lead to SHIP.
- A saved run whose files got Windows line ends, for example from Git, keeps its verdicts in `grade` and `regate`. Before, the judge could be asked about a case whose own checks had failed, or the whole run was refused.
- A run that prints a lot or looks at pictures no longer stops the whole evaluation.
- A task or a judge prompt that starts with "-" or "@" reaches the model. Before, Pi took it for an option or a file and the run failed.
- Saved traces keep long arguments of tool calls, so a check of a long handoff no longer fails because the trace was cut.
- When Pi fails, the end of its error output is kept, where the reason stands. Known forms of keys and your home folder are taken out before it goes into `results.yaml`. When several repetitions of a case fail, `skill_check_run` names every different reason, not only two.
- On Windows, a program that is stopped ends with everything it started, and Git no longer prints a remark on the line ends of each file of a fixture.
- A long note on the review page keeps every letter, and no cut leaves half of a character.

### Writing and improving skills

- Pi's `tool_search` no longer finds `skill_author` and `skill_improvement`, so a search for something else does not load them. The tools of the Harness still come when skills come up, now also when you write about skills while Pi is working.
- The Harness skill introduces itself to the model in one short sentence.
- `skill_author` returns each text of a draft once, not several times. The answer stays in the model's context.
- Lessons, drafts, contract reviews, calibrations, fixtures and saved runs may be far larger. A fixture, for example, may have up to 100,000 files and folders (before: 4,096). A refusal because of a size names the limit and usually what to do.
- A lesson can be taken from up to 1 MiB of Bookie's notes at once (before: 24,000 bytes). An older Bookie may still allow only 24,000 bytes. When Bookie does not answer in time, the message says so and no longer calls the notes unavailable.
- A trial of a changed skill takes up to 300 cases (before: 32).

## 1.3.0-v4.2 - 2026-12-28

- Compare an original and proposed project skill through separately approved Pi evaluations and validate saved answers and grades before offering adoption.
- Resume interrupted reviews without replaying model calls. Report answer and grading usage separately, including when a failed requirement makes grading unnecessary.
- Keep paired evaluation prompts isolated from profile instructions and local paths. Bind the reviewed proposal to the current project and provide an explicit undo.

## 1.2.1 - 2026-12-23

- Refresh the four linked packages and their exact dependency pins for the Principal release. The evaluation engine, scoring rules and public API are unchanged.

## 1.2.0 - 2026-11-30

- The pi-daddy record-v1 reader accepts `mcp:<server>/<tool>` capability ids, which pi-daddy 1.4.0 can write when `PI_DADDY_CHILD_MCP=1`. The vendored contract stays byte-exact to the pi-daddy 1.1.3 pin; the reader widens only `ledgerCapabilityIdentifier`, and only while the pinned pattern is the 1.1.3 one. Unknown namespaces and malformed `mcp:` ids are still refused. Upgrade skill-harness before enabling MCP tools for governed children.
- Harness tools (`skill_author`, `skill_check_run`, `skill_improvement`) are registered inactive and activated for the session when skills come up: a prompt mentioning skills, `SKILL.md` or `specification.yaml`, `/skill:skill-harness` or `/skill-harness create|author`, a read of this package's `SKILL.md`, an edit of a `SKILL.md` or `specification.yaml`, or a shell command naming `skill-harness`. An unrelated first request now carries only the skill entry (2,958 to 112 o200k proxy tokens). Set `PI_HARNESS_EAGER_TOOLS=1` to restore session-start activation.
- Tool choices are JSON Schema enums, so Pi refuses an out-of-range value with the allowed values listed. `skill_author` `controls[].trace` is one checked object: a malformed binding (wrong types, bad mode, missing identity, partial subject or unknown fields) is refused before calibration writes anything. Unknown trace fields were previously accepted and persisted.

## 1.1.0 - 2026-11-28

- Turn-1 Harness tools, focused and related results with expected-versus-observed detail, evaluation gaps, and a session-model fallback. Turn-1 activation is guarded in loader-only runtimes.

## 1.0.5 - 2026-11-26

- Removed all legacy pre-envelope `pi-daddy` ledger formats (`v1`/`v2`/bare-`v3`) and Herdr schema/adapter references; `pi-daddy-record-v1` is now the sole `pi-daddy` ledger adapter, re-pinned to `pi-daddy@1.1.3` (#154).
- Updated Pi qualification to require `Pi >= 1.6.1` (`QUALIFIED_PI_VERSIONS = ["1.6.1"]`; previously accepted `1.0.4`–`1.6.0` and legacy `0.83.0`) and updated CI transport qualification to Pi `1.6.1` (#154).
- Updated publish workflow provenance pin and rebuilt Pi extension bundles (`npm run build:ext`) with zero Herdr bytes.

## 1.0.4 - 2026-11-25

- Support structured `--turn-json -|<file>`, `--id`, `--unique`, and `--json` in `skill-harness harvest` with `parseSpec` validation and 48-char uniqueness-preserving capture directories.
- Redact `TOKEN=` / env credentials and quoted JSON/JS credentials (including escaped quotes) in `redactText` and harvest output.
- Parse comma-separated `PI_ECO_MODEL_FAST` and `ecosystem.json` `modelFallbacks.fast` in `defaultJudge()`, preferring non-metered providers unless metered judging is explicitly opted in.
- Synchronized Pi extension bundles (`npm run build:ext`).

## 1.0.3 - 2026-11-25

- Removed the final 3 leftover JEV string/type references from `src/` and synchronized Pi extension bundles.

## 1.0.2 - 2026-11-25

- Read saved results from supported newer Pi subject versions and retain exact judge qualification.
- Display the installed host qualification policy in CLI help.
- Build synchronized Pi bundles from canonical compiled workspace paths.

## 1.0.1 — 2026-11-25

- Updated `README.md`, `AGENTS.md`, `packages/cli/README.md`, and `packages/skill-harness/README.md` to document `skill-harness harvest` and `~/.pi/agent/ecosystem.json`, removing stale JEV / `decision-shadow` sections.
- Support both string and block-array `message.content` formats in `skill-harness harvest`.

## 1.0.0 — 2026-11-24

- Added `skill-harness harvest <session.jsonl> --out <dir>` CLI command (`harvestSessionToSpec`) with secret redaction.
- Resolved default fast judge from `~/.pi/agent/ecosystem.json` (`models.fast`) when `--judge` is omitted.

## 0.38.2 — 2026-11-24

- Permanently removed JEV and `experiments/decision-shadow/`, added contextual deferred Pi extension tool activation, qualified Pi `1.6.0` with `provider/model`, defaulted CLI `--parallel 4`, added Windows `pi.cmd` shim resolver, sanitized judge provider-failure diagnostics, added Gemini 3.5/3.8 Flash pricing, and added OIDC `publish.yml`.

## 0.37.0 — 2026-11-20

- Evaluations can share the selected task’s dispatch allowance and record attributable outcomes in project history. Reopening a saved scorecard consumes no extra evaluation slot.
- The dashboard distinguishes an unavailable evidence summary from a completed result. An optional history observer can no longer delay native execution past a session switch.
- The Harness remains usable with independently installed peers and with JEV off.

## 0.36.2 — 2026-11-18

- Recheck the actual cwd/arm-environment-selected Pi before every plain and structured subject turn. A changed, unavailable or unqualified selection stops before the next spawn, preserves completed transcript/trace evidence and stays ERROR on saved regrade without retries or judge calls. Published 0.36.1 checked only before the first turn.
- Bind direct adapter calls that omit a recorded Pi identity to their first qualified selection for later turns; an explicitly unavailable identity remains unavailable. Stable exact and flagged-patch subjects remain supported; the exact-only judge policy is unchanged.
- Add top-level seeded-scenario regressions for both execution modes and both mismatch directions. The production identity forwarding already existed; the new controls detect its removal and protect saved-failure reporting.

## 0.36.1 — 2026-11-18

- Refuse subject execution when its cwd/PATH-selected Pi differs from the run's recorded version, including seeded scenarios and loading probes; previously an arm could run a patch while results claimed an exact release.
- Keep plain and structured judges on exactly qualified Pi releases until judge-specific patch provenance can be recorded; subject patches remain accepted and flagged.
- Reconcile the four package READMEs with the current qualification and provenance rules. Existing results and recorded subject identities are unchanged.

## 0.36.0 — 2026-11-18

- Run a later patch of the newest qualified Pi release in its minor, flagged: Pi 1.5.3 is accepted and recorded as a patch of qualified 1.5.x (qualified: 1.5.2) in `results.yaml` (`harness_cli_qualification`), the run journal, each trace (`pi_qualification`) and the run summary. Earlier unlisted patches, new minors or majors, prereleases, build metadata and malformed or unavailable versions are still refused before the subject starts.
- Records without the flag read as before; a malformed flag is refused. Saved traces must still come from the exact Pi version the run recorded. A flagged patch has no transport qualification of its own.

## 0.35.6 — 2026-11-14

- Show configured base workspace, Git preparation, tool filters and session boundaries during task-contract authoring. This is not a live resource inventory or permission grant; run modes and arms may add resources, and ordinary multi-turn evaluation does not verify recall after `/new`.
- Preserve retained task identities, accepted reviews and exact judge inputs; no expected answers are exposed by the setup display.

## 0.35.5 — 2026-11-13

- Recheck the supported Pi 1.5.2 runtime in an isolated CI lane using scripted local answers, with native and Harness-adapter coverage and retained failure diagnostics. Older version fixtures and contract pins remain unchanged.
- Add a validation index separating reproducible transport and release checks from historical model results and privately retained acceptance. This CI/documentation patch changes no runtime behavior or model-quality claim.

## 0.35.4 — 2026-11-13

- Offer an optional evidence-review authoring pattern through `skill_author reference` with `pattern: "evidence-review"`. Its synthetic packets cover meaningful endpoints, reconstructible baselines, comparable conditions, normal-path coverage and scoped acceptance.
- Separate incorrect conclusions from invented claims of personally running checks. The reusable pattern includes valid alternatives and focused negative contrasts; every new author's expected labels remain proposed until reviewed. Existing judgments and saved answers are not rewritten or automatically accepted.

## 0.35.3 — 2026-11-13

- Show an intentionally cancelled evaluation as a settled, incomplete run in the optional dashboard. Cancellation still stops new work and preserves the original abort; resource limits and execution errors remain failures.
- Preserve Pi's explicitly provider-reported subject costs, including zero. Estimates require known model identity and complete priced usage; mixed or partial accounting stays unavailable. Subscription usage does not imply a zero bill. Judge and JEV costs remain separate.

## 0.35.2 — 2026-11-10

- Qualify exact Pi 1.5.2 for fresh evaluations through native and Harness transport controls, including multi-turn resume and CLI grading. Earlier qualified versions remain supported. Scripted compatibility checks do not establish model quality.
- Include this changelog in the installed Pi package, so Pi can show changes on subsequent updates. Adding the changelog establishes the first version baseline without a retrospective notification. Canonical release archives verify its bytes against the source.

## 0.35.1 — 2026-11-09

- Tool hints assess the first direct request in a multi-sentence prompt. Later references such as “name it” can accompany an explicit Bookie search or file read. Only the first tool is assessed. The whole prompt still passes the existing checks for exclusions before a call.

## 0.35.0 — 2026-11-09

- Set a per-session JEV call limit in Pi or the Pi Daddy dashboard. The default allowance is 300; JEV remains off until enabled. Paid manual calls, workflow advice and optional tool hints draw from the same allowance.
- Opt in to tool suggestions separately. Eligible prompts can receive a short advisory for both the operator and the acting agent when a supported, available tool scores above 90%. A hint does not invoke or authorize that tool.
- Changing the limit preserves calls already used. Session budget bookkeeping does not restore permission, a provider credential or storage consent.

## 0.34.2 — 2026-11-09

- Optional JEV workflow advice returns YES only when the raw probability is strictly greater than 90%. A valid score of 90% or less returns insufficient confidence; a missing or failed answer is unavailable. The tool preserves raw probabilities and does not approve actions or change historical research scores.

## 0.34.1 — 2026-11-07

- Expose the installed evaluation schema, a parser-valid generic example and area-relative file guidance through read-only `skill_author reference`, before project or model selection. Embed the canonical schema with the extension so another package's core version cannot change the reference.
- Direct invalid drafts back to the reference and explain that a valid draft must be applied before task-contract review. `judge_persona` is instruction text; preparing it neither selects nor calls a judge.
- Turn meaningful manual validation into proposed reusable regressions, with explicit adoption and unchanged-decision reuse. Keep ordinary implementation tests, expected-label review, model-call authorization and human usability evidence distinct.

## 0.34.0 — 2026-11-07

- Add task-first authoring review: retain the selected brief and tasks before preferred controls, map blocking criteria to obligations and materiality, and examine a minimal valid alternative without imposing an extra example quota. Mechanical checks verify selected source identity, exact quotes, coverage and freshness; semantic judgment remains with the author/reviewer.
- Present one concise operator control-label review with full evidence on demand. Reuse exact accepted reviews while inputs match; recover a manifest saved before an interrupted receipt write without overwriting conflicting evidence. Existing CLI calibration formats and historical results remain compatible.
- Guide optional JEV advice toward one consequential evidence choice after deterministic checks, including selected Bookie retrieval or public Scout research. No automatic calls, routing, permissions, model changes or training follow from advice.
- Include the linked decision-learning guide in installed packages and verify shipped guide bytes in canonical archives. Keep generated skills usable with Pi alone and optional ecosystem integrations separate.

## 0.33.0 — Published

- Qualify exact Pi 1.5.0 through scripted native and supported-adapter controls; retain earlier version qualification without claiming model quality or universal host compatibility.
- Add explicit subject/judge thinking requests and requested versus observed model/effort provenance. Preserve unknown effective settings, profile-bound calibration/reuse and scenario/repetition comparison identity.
- Report retained versus fresh judge evidence, runtime versus product outcomes and nullable reported token coverage, including malformed/error attempts. Missing judge billing remains unavailable.
- Add an optional bounded current-session summary to the existing Daddy dashboard. Display errors cannot fail completed evaluation work.
- Turn an exact optional Bookie lesson reference into an existing authoring project proposal without accepting labels, changing a skill or authorizing training/adoption. Add portable role and product-development examples without changing runtime dependencies.

## 0.32.4 — 2026-10-28

- Add optional author-declared criterion dimensions and offline saved-evidence reporting in `diagnose`, with a readable `--format text` view. Separate task correctness, additional method completeness and mixed criteria without changing recorded votes, grades or acceptance gates.
- Verify saved rubric and judge-input bindings before grouping votes. Missing or damaged evidence stays unavailable; mixed criteria remain indivisible. No model calls or result mutations are needed.
- Guide authors to keep independently decidable requirements separate where useful. Dimension metadata does not bypass calibration manifest identity checks or human label review.

## 0.32.3 — 2026-10-28

- Guide skill and evaluation authors to distinguish required behavior, optional improvements and issues that justify blocking acceptance. Separate factual support from severity, allow supported alternatives under the same contract, and challenge positive controls with plausible contract-breaking behavior.
- Ask the operator only about unresolved distinctions that would change an acceptance decision. Existing schemas, execution gates, human calibration-label review and historical results remain unchanged.

## 0.32.2 — 2026-10-27

- Qualify exact Pi 1.4.0 for fresh subject execution using native scripted transport captures and the supported adapter and scoring pipeline. Other unqualified versions still fail before subject execution. Real model quality, subscription authentication and OS containment remain separate qualifications.

## 0.32.1 — 2026-10-27

- Warn during evaluation preflight when a required read-path string looks like a regular expression and matches a supplied fixture only as a pattern. Recommend explicit `matches` syntax before spending model calls; literal equality and existing evaluation gates remain unchanged.
- Preserve legitimate pattern-like filenames and avoid speculative warnings when no supplied fixture supports the diagnosis.

## 0.32.0 — 2026-10-23

- Add optional reviewed checklist votes to calibration controls. A matching overall failure no longer counts as calibrated when it fails different criteria; report criterion disagreements separately from overall verdict disagreements. Existing controls remain compatible.
- Reuse verified saved judgments when only the reviewed criterion expectations change, recomputing matches against current labels without sending those labels to the judge or spending new calls. Refuse contradictory saved criterion votes.
- Guide Pi-native authors through common requirements, scenario-specific facts, complete positive controls, focused negative controls and explicit ambiguity rules before evaluation. Skills remain portable to Pi, with optional pi-daddy wrappers kept separate.

## 0.31.0 — 2026-10-20

- Check response-evaluation reference completeness and instruction mappings during authoring/preflight. Missing reference warnings require review; they do not automatically disclose fixtures or judge semantics.
- Separate answer-judge calibration from execution-gate qualification, retaining assertions and neutral label disagreements. Select controls and reuse exactly matching, immutable historical judge records with an offline call plan.
- Diagnose the cheapest evidence-preserving next step per scenario. Selectively regrade saved answers into a new directory, preserving original judgments and honestly stale input/persona identities.
- Distinguish instructed skill loading, observed source reads, returned answers and untested autonomous selection. Prompt/tool echoes cannot satisfy the loading probe.
- Bound subprocess output and process telemetry, propagate cancellation, stop dispatch after failure, and settle owned Linux process groups. Retain active snapshots and final private summaries; optional sampled RSS/write thresholds are process controls, not model budgets or OS isolation.

## 0.30.0 — 2026-10-15

- Develop skills from an idea inside the current Pi session. Persist the brief, ask one necessary question at a time, preview exact changes, and create portable Pi skills with evaluations in the same or a separate repository. Optional pi-daddy agent definitions remain separate from the skill and its runtime dependencies.
- Add shared evaluation authoring checks, explicit scenario tool profiles, requirement mappings, judge-only source references, and response-versus-code evidence selection independent of seeded workspace mode.
- Prepare and review calibration controls using complete transcripts and the same judge prompt as real runs. Preserve positive, negative and equivalent valid controls, exact inputs, mismatches and infrastructure failures without changing historical scores or assigning training labels.
- Retain verified execution evidence and exact private judge inputs across run, grade, regate and browser rejudging. Snapshot selected references consistently with recorded rubric hashes; disable tools and MCP for judges.
- Add offline preflight and saved-result diagnosis, keeping semantic model failures separate from missing evidence, infrastructure errors and stale configuration. Fresh transfer cases remain distinct from calibration.
- Qualify exact Pi 1.1.0 alongside 1.0.4 through local scripted transport tests. This does not qualify other Pi versions, subscription authentication, model quality or online process isolation.

## 0.29.0 — 2026-10-10

- Ask for a Pi-native JEV provider/model before paid-call and storage consent. Reuse selected provider authentication, recheck session/candidate/model configuration after auth, and avoid implicit fallback or retries. Version native result provenance separately from legacy OpenRouter records; cost is a catalog estimate and backend-resolved model identity stays unknown.
- Centralize consented workflow/manual collections under a configurable private data root, partition by session, expose the root in status and provide an offline metadata-only collections inventory. Existing files stay untouched; no data is automatically designated for training.
- Add offline `decision import-workflow` for explicitly selected legacy-v2 and native-v3 JEV workflow inputs and retained engineering evidence. Verify source/input hashes, actual recorded session/tool linkage and both collection-time and current supplied storage consent.
- Reuse the existing reviewed-case, independent-label and grouped-export workflow. Import receipts remain unlabeled and ineligible for training/export; provider predictions and AI review conclusions never become training answers. Import remains offline and explicit; no automatic training or runtime authority is added.
- Preserve caller-claimed versus historically observed candidate provenance, verify retained evidence copies without following original paths, and retain explicit placeholder-redaction provenance without removed values.

## 0.28.0 — 2026-10-09

- Make JEV workflow advice stage-aware: callers supply `stage`, `nextAction` and `uncertainty` alongside requirements/evidence. The question evaluates that next action, not premature final acceptance. Update Principal alongside Harness; retained v1 records remain historical, and new selections use v2.
- Add an optional dashboard control bridge using the existing parent-session paid-call and LoRA-storage dialogs. Report provider readiness and remaining calls without a paid probe. Session changes and disabling invalidate unanswered activation.
- Retain exact outbound input bytes and explicitly selected hash-verified local references. `link-outcome` attaches later matching-candidate engineering evidence without a provider call; links remain unlabeled with unassessed independence and no export/training permission. When Principal is available, observe the candidate through its canonical session/workspace API rather than duplicating its fingerprint algorithm.
- Frame native Pi JSON output on LF only, preserving legal Unicode line separators and split UTF-8 characters instead of misclassifying valid captured records as malformed.

## 0.27.0 — 2026-10-09

- Expose structured JEV advice to native Pi tool-only Codemode while preserving session consent, per-enable LoRA storage choice, deduplication and cancellation.
- Add opt-in offline workflow-convergence decision fixtures for workspace/identity mismatches, evidence repair and safe repeated-check reuse; preserve the original corpus and exclude automatic diagnostic ingestion or training.

## 0.26.2 — 2026-10-09

- Import the current pi-daddy Auto permission provenance and session toggle facts without inventing human approval or review verdicts. Historical bare-ledger pins remain unchanged.
- Report the loaded Harness package generation through Pi's native event bus for the ecosystem Versions view. A later installation does not change that reported loaded version; shutdown detaches the reporter.


## 0.26.1 — 2026-10-08

- Separate JEV session authorization from provider readiness at activation. Missing or blank OpenRouter keys receive actionable guidance without a paid probe; key presence alone does not claim provider access.
- Accept the exact pi-daddy 0.46.1 current-record contract, preserving expired and canceled approval outcomes as refused delegations. Historical ledger pins remain unchanged.
- Keep consent, storage choice, session binding, cancellation, deduplication and unlabeled training status unchanged. Native Pi classifier transport migration requires a separate evidence contract and is not silently enabled.

## 0.26.0 — 2026-10-08

- Add a coordinator-owned `jev_advice` tool with status/evaluate actions for selected handoff evidence. `/skill-harness jev enable workflow` requests explicit session-scoped paid-call authorization and a fresh LoRA storage choice; existing manual activation remains manual.
- Bind selected input receipts to actual Pi session and tool-call identities. Retained records remain unlabeled, distinguish selected claims from verified public captures, and do not authorize export or training.
- Bound automatic requests, reuse identical packets, propagate cancellation and suppress retries after failures. Return measured model identity, latency and nullable usage/cost even when storage is declined.

## 0.25.1 — 2026-10-08

- Preserve exhausted adapter exceptions as execution failures when saved transcripts are regraded, including legacy failure headers; recovered retries remain eligible.
- Export schema 2 binds producer-computed duplicate-input receipts and Node/Unicode version metadata into hashed rows. Python validates the exact receipt instead of recomputing with different Unicode tables; older packets require re-export and a new exact-manifest training review.

- Preserve legal Unicode line separators inside JSONL examples in both generated Python export validation and training-data loading. Re-export an existing affected packet with this version; do not edit its hash-bound script or manifest.
- Update development tooling to patched Vitest 4.1.11 and Vite 6.4.4, retaining Node 20 support. Refresh affected development dependencies and preserve project source aliases, temporary-file cleanup and generated-output exclusions in the supported Vitest project configuration. Production dependencies are unchanged.

## 0.25.0 — 2026-10-08

Package the opt-in decision workflow as `skill-harness decision`. Add exact Pi 1.0.4 subscription comparisons, independent-label reports, grouped dataset export and a reproducible local LoRA preparation workflow. Every interactive JEV enable asks for current-session storage consent; noninteractive runs require an explicit choice. Retained selected inputs stay unlabeled and cannot grant training permission. Preserve OpenAI Decisions exclusion and all existing runtime authority boundaries.

## 0.24.3

- Add explicit `pi-daddy-record-v1` ingestion for current native governance ledgers, pinned to the corrected pi-daddy 0.44.3 producer contract. Verify closed envelope/body schemas and the full hash chain before normalizing observations.
- Preserve historical bare-v3/v2 selectors and retain current model, definition, usage and execution identities without inventing grants or subjective verdicts.
- Enforce current schema negation, unique-array and exclusive numeric-bound constraints; reject unknown fields and torn or tampered records.

## 0.24.2 — release-state documentation and verification (2026-10-07)

- Separate source release targets from live npm and GitHub state in release documentation, so candidate preparation cannot be mistaken for a publication claim.
- Re-verify the Pi 1.0.4 extension-loader fix through the canonical pack path and an isolated npm installation without changing runtime behavior.

## 0.24.1 — Pi 1.0.4 extension-loader compatibility (2026-10-07)

- Declare TypeBox as a wildcard host-provided peer in the published Pi extension package while retaining it as a development dependency for builds and tests. This prevents a duplicate runtime copy and removes Pi 1.0.4's extension-loader warning.

## 0.24.0 — stable Pi qualification and final conformance (2026-10-07)

### Fixed

- Refuse fresh subject execution unless `pi --version` reports exactly `1.0.4`; unavailable, prerelease, older and newer versions produce a durable execution ERROR before subject spawn. They cannot silently select historical parsing or become judgeable during saved regrading.
- Match runtime final eligibility: concatenate visible text blocks without an inserted separator or trimming, reject tool-call or unknown block types as finals, and mark empty/thinking-only finals unavailable. Whitespace-only bytes remain preserved. Existing trace redaction is unchanged.
- Record settled `length` stops as `truncated` with the precise output-limit reason. Recorded provider or execution failures stop dependent structured turns. Known unavailable execution does not trigger the empty-answer retry; the existing provider-only empty-response retry for text-only compatibility adapters remains unchanged.
- Keep a bounded state marker when dropping streaming update payloads, so later activity invalidates an earlier final. Malformed update records remain errors, and malformed-line diagnostics are emitted once by the parser.
- Copy actual capture provenance verbatim from its original producer commit, pin that source separately, and share the runtime/harness final conformance table over the unchanged captures.

### Compatibility

- This corrected prerelease supersedes rc.1 for evaluation. The published rc.1 tag and artifacts remain immutable; this change does not assert npm publication or stable promotion.

- Retained result schemas remain readable. Exact Pi `0.83.0` raw captures retain their fixture-backed historical parser, which does not claim current settlement qualification; all other parser versions are unqualified. Structural capture errors (missing/duplicate tool identities, unmatched completions, malformed messages) apply to every parsed version and make objective trace evidence ERROR. Historical raw final text now uses the same separator-free, untrimmed assembly, which can affect whitespace-sensitive output-gate regexes on newly parsed captures; saved artifacts are not rewritten.
- Fresh structured runs end at a recorded provider or execution failure, including when no assistant text is available. This restriction is not limited to scenarios with trace gates. No model-quality evaluation or additional Pi version qualification is claimed.

## 0.24.0-rc.1 — Pi 1.0.4 settlement evidence (2026-10-07)

### Fixed

- Require settled Pi 1.0.4 delivery before judging. Terminal errors, aborts, missing settlement, malformed captures and nonzero process exits remain infrastructure ERROR during both new runs and saved regrading.
- Preserve the latest assistant final and its whitespace; an earlier successful answer cannot replace a later failure. Successful settled retries can supersede transient transport diagnostics without changing the existing empty-response retry policy.

### Changed

- Label requested Agent tasks and outstanding parent tool calls without claiming observed child launches or child concurrency.

### Added

- Add sanitized, hash-pinned actual Pi 1.0.4 CLI captures and parser, adapter, run and regrade regressions. Legacy version handling remains separate.
- Prepare synchronized prerelease package metadata. This candidate does not claim remote-provider qualification or npm publication, and does not promote a stable version or the npm latest tag.

## 0.23.0 — Structured judge votes (2026-10-04)

### Changed

- Require new judge replies to use one JSON object with ordered criterion votes, an overall verdict, and reasons; parse the first complete object, including fenced replies, and strictly validate its shape and criterion count.
- Retry one invalid judge reply with the original prompt plus its validation error. If the retry is also invalid, record the repetition as UNGRADED and retain both raw replies.

### Added

- Record `judgeFormat: json` on newly judged repetitions while continuing to load retained prose-format results without migration.

## 0.22.4 — Incomplete criterion votes are UNGRADED (2026-10-04)

### Fixed

- Repetitions with any ERROR criterion vote after the judge retry now aggregate as UNGRADED; previously a raw overall PASS could credit incomplete evidence. UNGRADED reps remain in the denominator as non-passes, passing siblings can still meet the scenario threshold, and existing FAIL ship-bar allowances apply.
- Offline `rescore` reclassifies retained missing-vote repetitions without changing raw judge evidence or spending model tokens.

### Added

- Add the UNGRADED verdict and optional `ungraded_reps` count to results schemas 2 and 3. Reports and `list` surface the count separately from judged failures; lift and stability do not label ungraded results as behavioral failures.

## 0.22.3 — Judge criterion-vote recovery (2026-10-01)

### Fixed

- Judging now retries missing criterion votes once with identical judge input; previously missing votes remained ERROR immediately. Record optional `judgeRetries: 1`, count both calls, and retain ERROR votes and the last raw reply if the retry also fails. Judge prompts and overall verdict semantics are unchanged.

### Added

- Add `regrade <run-dir> --unparsed-only` to repair only retained repetitions with ERROR criterion votes using their recorded judge, without rerunning subjects or rejudging clean repetitions.

## 0.22.2 — Fireworks model prices (2026-10-01)

v0.22.1 was tagged before the version bump and has no published artifacts; this release supersedes it.

### Fixed

- Add current Fireworks token prices for DeepSeek V4.1 Flash and Nemotron Lightning 3.5 30B A3B.

## 0.22.0 — Objective output assertions (2026-10-01)

### Added

- Add `assert.output_matches` and `assert.output_excludes` regex gates over the final assistant message.
- Re-evaluate output gates from retained transcripts with `regate`, without rerunning the subject or spending judge calls on objective failures.
- Reject unknown assertion keys and invalid output regexes during lint.

## 0.21.0 — Split skill and spec roots (2026-09-30)

### Added

- Add `--specs <root>` and `SKILL_HARNESS_SPECS` so skill text can remain in one repository while specifications, fixtures, post-tests, and results live in another.
- Record whether each source hash came from the skills root or the specs root.
- Report each spec's root in `list` and reject duplicate specs across both roots.

## 0.20.0 — Pi-only model routing (2026-09-29)

### Changed

- Route subject, judge, and spec-drafting model calls exclusively through Pi.
- Change the default judge and `suggest` model to `openai-codex:gpt-5.6-sol`.
- When a retained result records the removed direct-Claude judge provider, use the current Pi default for its next judge-backed rewrite and record the new judge.
- Reconcile active documentation with the current command surface.

### Removed

- Remove direct Claude CLI / `claude-code` judge routing.
- Remove obsolete handoffs, superseded plans, dated measurements, and draft posts.

## 0.19.0 — Pi subject usage accounting (2026-09-29)

### Changed

- Use structured Pi capture by default.
- Record nullable per-repetition subject input, output, and cache-read token counts.
- Derive subject cost from the dated repository price table at `packages/adapters/prices/model-prices.json`.

### Known limitation

- Judge usage is not yet recorded.
