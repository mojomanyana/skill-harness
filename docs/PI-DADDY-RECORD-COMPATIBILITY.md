# Pi-daddy record compatibility

`pi-daddy-record-v1` is the sole pi-daddy ledger adapter, reading native
`.pi/pi-daddy/grants.jsonl` record-v1 envelopes and their current governance
bodies pinned under `contracts/pi-daddy/ledger-record/v1/PINNED.json`.

```ts
import { collectTrajectorySources } from "@skill-harness/adapters";

const observed = collectTrajectorySources(repositoryPath, [{
  adapter: "pi-daddy-record-v1",
  path: ".pi/pi-daddy/grants.jsonl",
  required: true,
}]);
// Treat every observed.errors entry as unavailable evidence.
```

`normalizePiDaddyRecordLedgerV1(text)` directly reads the same complete native
file. Preserve its original bytes; no manual envelope stripping is required.
Both the envelope and its body must satisfy their pinned closed schemas, with
one documented exception: the reader also accepts the `mcp:` capability
namespace ahead of the pi-daddy release that introduces it (see
[the last section](#reader-first-mcp-capability-namespace-temporary-superset)). The
reader also verifies contiguous sequence numbers, exact previous-line hashes,
canonical record digests, unique record identities and envelope/body kind agreement.
It rejects self-parent execution identities and timestamp reversals within an
execution. It rejects the whole source on damaged or unsupported evidence, including a torn final line.
Producer-valid identities that cannot fit the retained trajectory identity grammar
also report unavailable evidence. For example, native `workspaceId: "feature/x"`
is valid for the producer but cannot fit the normalized ID alphabet
`[A-Za-z0-9._:-]` or its 128-character bound.

Each native body produces one observation with `source: pi-daddy-record-v1`.
Lifecycle states map to `child_started`, `child_running`, `child_completed`, or
`child_failed`. A blocked capability decision maps to `child_spawn_refused`.
Other body kinds retain their native names.

Model, thinking, definition, usage, null/zero and native identity fields remain
in redacted/bounded attributes; execution identities and relevant digests are
also normalized. Credential-shaped identity arrays and retained map keys reject
the source instead of silently renaming authority; schema diagnostics redact
credential-shaped paths. Raw source bytes remain the authoritative evidence for any
field redaction truncates. A completed child record is an observed producer
claim, not independent evidence of task correctness, cleanup, or billing.
A hash chain checks internal consistency, not the authenticity of its author.

The pin generator reads immutable producer Git objects:

```sh
node scripts/vendor-pi-daddy-record-v1-contract.mjs /path/to/pi-daddy --check
```

Changing this contract requires a new immutable producer pin, its byte-exact
schema and fixture artifacts, meaningful negative controls, and regenerated
extension bundles. Never permit arbitrary unknown fields or rewrite captured
records to make a contract failure pass.

## Reader-first `mcp:` capability namespace (temporary superset)

The reader accepts one thing the `pi-daddy@1.1.3` pin does not: capability
identifiers in the `mcp:` namespace, written `mcp:<server>/<tool>` (for example
`mcp:docs/search`). pi-daddy is adding that namespace behind a switch that is
off by default, and no released pi-daddy writes it yet. The reader goes first
because one line that fails validation rejects the whole ledger: a Harness
release that accepts `mcp:` has to exist before any ledger can hold such an
identifier.

The pinned capability pattern is

```text
^(?:tool:|ext:|skill:|agent:|workspace:|context:)[A-Za-z0-9@*][A-Za-z0-9@*._/-]{0,255}$
```

and the reader validates governance bodies against

```text
^(?:tool:|ext:|skill:|agent:|workspace:|context:|mcp:)[A-Za-z0-9@*][A-Za-z0-9@*._/-]{0,255}$
```

which is the pattern pi-daddy will publish. Nothing else differs from the pin.
The namespace list stays closed, so `net:example` is still rejected, and the
identifier tail keeps the pinned first-character rule, character class and
256-character bound, so `mcp:`, `mcp:docs search` and `mcp:docs:search` are
still rejected. Every site that names a capability (the `requested`,
`parentGrant`, `effective`, `denied`, `clipped`, `gatedBlocked` and `approved`
arrays and the keys of the four approval maps) shares the one definition and
widens together.

The vendored files do not carry this. They stay byte-exact to the pinned
producer commit, and CI re-derives them from that commit, so the widening
lives in the reader: `piDaddyRecordV1ReaderGovernanceSchema` in
`packages/adapters/src/pi-daddy-record-v1.ts` replaces the pattern of
`$defs.ledgerCapabilityIdentifier` only when the pinned pattern is exactly the
1.1.3 one above. A pin with any other pattern is read exactly as pinned. An
accepted `mcp:` record still carries `contract_commit` for the 1.1.3 pin,
because that is the contract the reader was built against; the pinned schema
on its own would not accept it.

When the pi-daddy release that publishes the `mcp:` namespace exists:

1. Re-pin to it. Update the commit, tree and version in
   `scripts/vendor-pi-daddy-record-v1-contract.mjs` and the ref in the
   `pi-daddy-record-v1-contract` CI job, then regenerate the vendored files
   from that immutable commit and run the script with `--check`.
2. Confirm that the regenerated pattern equals the second pattern above. If it
   differs, the producer changed its mind and this superset was wrong: resolve
   that before releasing.
3. Delete the superset from `packages/adapters/src/pi-daddy-record-v1.ts` and
   validate bodies against `PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA` again. The
   test "differs from the pinned 1.1.3 governance schema only in the capability
   identifier pattern" fails after the re-pin until this is done.
4. Remove the three tests that import the superset's constants or function,
   remove this section and the notes that point to it, and update the version
   named in the other documents. Keep the acceptance and rejection tests: they
   use only the public reader and then hold against the pin alone.
