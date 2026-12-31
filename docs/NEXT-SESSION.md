# Current State & Handoff

## Active Architecture

- **Pi-only runtime (Pi >= 1.6.1)**: Pi is the sole subject, judge, and spec-drafting executable. Older Pi releases (`< 1.6.1`) and legacy `0.83.0` capture compatibility have been removed.
- **Pi qualification**: `QUALIFIED_PI_VERSIONS = ["1.6.1", "1.9.0"]`; CI runs `scripts/pi-qualification/capture.mjs 1.6.1` across both native and adapter stages with a loopback scripted provider.
- **Pi-daddy contract**: `pi-daddy-record-v1` is the sole pi-daddy ledger adapter, pinned under `contracts/pi-daddy/ledger-record/v1/` to `pi-daddy@1.1.3`. Legacy `v1`/`v2`/bare-`v3` ledger formats and Herdr fields/enums are removed. See [PI-DADDY-RECORD-COMPATIBILITY.md](PI-DADDY-RECORD-COMPATIBILITY.md).
- **Reader-first `mcp:` capability ids (temporary)**: the reader accepts `mcp:<server>/<tool>` capability identifiers ahead of the pi-daddy release that introduces them, as an explicit superset in `packages/adapters/src/pi-daddy-record-v1.ts`; the vendored contract is unchanged. This must be released before pi-daddy can write such an id. When that pi-daddy release exists, re-pin to it and delete the superset: the steps are in [PI-DADDY-RECORD-COMPATIBILITY.md](PI-DADDY-RECORD-COMPATIBILITY.md#reader-first-mcp-capability-namespace-temporary-superset).
- **Fictional exercises & judge defaults**:
  - Use `skill-harness harvest unresolved-review --out <dir>` to save a fictional test. Other exercises are `repeat-without-evidence`, `change-of-scope`, `failed-verification` and `takeover-resume`. Harvest accepts no conversation, file selector, command or prompt. It writes a test specification only. It never installs a skill or runs a model.
  - `defaultJudge()` resolves `models.fast` and `modelFallbacks.fast` from `~/.pi/agent/ecosystem.json` when `--judge` and env overrides are omitted.
- **Contextual tool activation**: the three Harness tools are inactive on the first request and activated by `packages/pi-extension/src/activation.ts` (skill prompts, `/skill:skill-harness`, reading this package's `SKILL.md`, editing a `SKILL.md`/`specification.yaml`, `skill-harness` in a shell command, a message about skills that arrives while Pi is working). All three have the exposure `direct`: with `deferred`, Pi's `tool_search` finds them although they are inactive. This replaced Turn-1 activation; `PI_HARNESS_EAGER_TOOLS=1` restores it. `test/activation.test.ts` fails if a tool becomes active on an unrelated first turn. Tool string choices are `enum`s (`src/schema-enum.ts`), and `skill_author` `controls[].trace` is one object in the schema whose shape `assertTraceBinding` enforces before any manifest is written; `test/tool-schema.test.ts` pins both and the tool-text byte budgets.
- **Authoring entry points**: `/skill-harness create <idea>`, `author`, and `skill_author` retain briefs, preview/apply exact drafts, prepare controls, and collect explicit label review.

## What the product retains

The current release retains bounded tool completion facts and exact private judge-input artifacts to run/grade/regate. Saved evidence must match the original digest, identity, and assistant turns; unbound evidence stays unknown. What a judge was not shown stands in `rep_judgments[].judgments[].input.not_shown` and beside the verdict. See [JUDGE-EVIDENCE.md](JUDGE-EVIDENCE.md) and [VALIDATION-INDEX.md](VALIDATION-INDEX.md).

## Before handing off a change

1. Run `npm run build:ext`, `npm run typecheck`, `npm run check:ext`, and `npm test`.
2. Run `node scripts/vendor-pi-daddy-record-v1-contract.mjs ../pi-daddy --check` when touching `pi-daddy` contract files.
3. Run `git diff --check` and confirm no `.pi/`, `scratch/`, release artifacts, or provider credentials are staged.
