import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { startAuthoring } from "../src/authoring.js";
import { recordImprovementProposal, inspectImprovementProposal } from "../src/improvement.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "harness-improvement-"));
  roots.push(root);
  const name = "role";
  const skill = join(root, "skills", name, "SKILL.md");
  mkdirSync(join(root, "skills", name), { recursive: true });
  writeFileSync(skill, "Original role");
  startAuthoring({ root, name, idea: "Selected role improvement" });
  return { root, name, skill };
}
const proposal = {
  change: "Qualify customer-reported outcomes",
  appliesWhen: "Draft includes pilot measurements",
  doesNotApplyWhen: "No empirical claims are made",
  reconsiderWhen: "Evidence is independently verified",
  evidence: {
    reference: { kind: "context", bundleId: "sha256:" + "b".repeat(64) },
    excerptSha256: "a".repeat(64),
    bytes: 100,
  },
};
it("records and reuses only a selected proposal, with no raw memory, skill mutation or inferred adoption", () => {
  const { root, name, skill } = setup(),
    before = readFileSync(skill);
  const first = recordImprovementProposal(root, name, proposal),
    second = recordImprovementProposal(root, name, proposal);
  expect(first.status).toBe("recorded");
  expect(second.status).toBe("reused");
  expect(second.id).toBe(first.id);
  expect(first.proposal).toMatchObject({
    accepted: false,
    trainingEligible: false,
    untrusted: true,
    modelQualityEvaluated: false,
  });
  expect(readFileSync(skill)).toEqual(before);
  expect(inspectImprovementProposal(root, name, first.id)).toMatchObject({
    targetMatches: true,
    sourceCurrentness: "requires-resolver",
    adoption: "not-authorized",
  });
  expect(JSON.stringify(inspectImprovementProposal(root, name, first.id))).not.toContain(
    proposal.change,
  );
  writeFileSync(skill, "New authorized candidate");
  expect(inspectImprovementProposal(root, name, first.id).targetMatches).toBe(false);
  const changed = recordImprovementProposal(root, name, proposal);
  expect(changed.id).not.toBe(first.id);
  expect(readFileSync(first.path, "utf8")).not.toContain("New authorized candidate");
});
it("keeps a long lesson whole, and a refusal names the sizes", () => {
  const { root, name } = setup();
  const change = `${"Check every number against its source. ".repeat(2000)}The end.`;
  const inputIds = Array.from({ length: 100 }, (_, i) => "TSK-" + String(i).padStart(26, "0"));
  const evidence = { ...proposal.evidence, bytes: 400_000, reference: { ...proposal.evidence.reference, inputIds } };
  const saved = recordImprovementProposal(root, name, { ...proposal, change, evidence });
  expect(JSON.parse(readFileSync(saved.path, "utf8"))).toMatchObject({ change, evidence });
  expect(inspectImprovementProposal(root, name, saved.id).targetMatches).toBe(true);
  expect(() => recordImprovementProposal(root, name, { ...proposal, change: "x".repeat(100_001) })).toThrow(
    "The text of change has 100001 bytes; at most 100000 are possible. Put long material into a file beside the skill and name that file here",
  );
});
it("rejects altered proposal records, unsupported targets and unbounded evidence before reuse", () => {
  const { root, name, skill } = setup();
  const first = recordImprovementProposal(root, name, proposal);
  for (const inputIds of [
    ['TSK-00000000000000000000000002\n'],
    ['TSK-Z0000000000000000000000002'],
    ['XYZ-00000000000000000000000002'],
  ]) {
    expect(() => recordImprovementProposal(root, name, {
      ...proposal, evidence: { ...proposal.evidence, reference: { ...proposal.evidence.reference, inputIds } },
    })).toThrow(/input identity/);
  }
  expect(recordImprovementProposal(root, name, {
    ...proposal, evidence: { ...proposal.evidence, reference: { ...proposal.evidence.reference, inputIds: ['TSK-00000000000000000000000002'] } },
  }).status).toBe('recorded');

  writeFileSync(first.path, "altered");
  expect(() => recordImprovementProposal(root, name, proposal)).toThrow(/conflicts/);
  expect(() => inspectImprovementProposal(root, name, first.id)).toThrow(/identity/);
  const fabricated = JSON.stringify({ ...first.proposal, accepted: true }) + "\n";
  const fakeId = createHash("sha256").update(fabricated).digest("hex");
  writeFileSync(
    join(root, ".skill-harness/authoring", name, "improvements", fakeId + ".json"),
    fabricated,
  );
  expect(() => inspectImprovementProposal(root, name, fakeId)).toThrow(/approval/);
  const arbitrary =
    JSON.stringify({
      ...first.proposal,
      evidence: { ...first.proposal.evidence, reference: { privateText: "PROTECTED_DATA" } },
    }) + "\n";
  const arbitraryId = createHash("sha256").update(arbitrary).digest("hex");
  writeFileSync(
    join(root, ".skill-harness/authoring", name, "improvements", arbitraryId + ".json"),
    arbitrary,
  );
  expect(() => inspectImprovementProposal(root, name, arbitraryId)).toThrow(/reference/);
  expect(() =>
    recordImprovementProposal(root, name, {
      ...proposal,
      evidence: {
        ...proposal.evidence,
        reference: { ...proposal.evidence.reference, privateText: "PROTECTED_DATA" },
      },
    }),
  ).toThrow(/shape/);
  expect(() =>
    recordImprovementProposal(root, name, {
      ...proposal,
      evidence: { ...proposal.evidence, bytes: 1_048_577 },
    }),
  ).toThrow(/bounded/);
  writeFileSync(skill, "x".repeat(64 * 1024 * 1024 + 1));
  expect(() => recordImprovementProposal(root, name, proposal)).toThrow("SKILL.md has 67108865 bytes; a file of a skill proposal may have at most 67108864. Split it into smaller files");
});
