import { afterEach, describe, expect, it, vi } from "vitest";
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureInventory, FIXTURE_LIMITS } from "../src/util/fixture-inventory.js";
import { dirSha256 } from "../src/sources.js";
import { createWorkspace, diffSnapshots, snapshotPaths } from "../src/workspace.js";

const directories: string[] = [];
function temporary(): string {
  const path = mkdtempSync(join(tmpdir(), "harness-fixture-")); directories.push(path); return path;
}
function sparse(path: string, size: number): void {
  const fd = openSync(path, "w");
  try { ftruncateSync(fd, size); } finally { closeSync(fd); }
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("selected fixture bounds", () => {
  it("keeps Git's remark about the line ends of each file out: those of 10,000 files stopped Git with ENOBUFS", () => {
    const fixture = mkdtempSync(join(tmpdir(), "sh-line-ends-"));
    writeFileSync(join(fixture, "a.txt"), "one\ntwo\n");
    for (const [name, value] of [["COUNT", "1"], ["KEY_0", "core.autocrlf"], ["VALUE_0", "true"]]) vi.stubEnv(`GIT_CONFIG_${name}`, value);
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      createWorkspace({ fixture }, { specDir: "/" }).cleanup();
      expect(written.mock.calls).toEqual([]);
    } finally {
      written.mockRestore(); vi.unstubAllEnvs(); rmSync(fixture, { recursive: true, force: true });
    }
  });
  it("preserves the existing path/NUL/bytes/NUL digest and per-file snapshots", () => {
    const dir = temporary();
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "z.bin"), Buffer.from([0, 255, 17]));
    writeFileSync(join(dir, "a.txt"), "alpha");
    const expected = createHash("sha256").update("a.txt\0alpha\0nested/z.bin\0").update(Buffer.from([0, 255, 17])).update("\0").digest("hex");
    expect(dirSha256(dir)).toBe(expected);
    const before = snapshotPaths(dir, "empty-git");
    expect(before?.get("a.txt")).toBe(createHash("sha256").update("alpha").digest("hex"));
    expect(diffSnapshots(before, snapshotPaths(dir, "empty-git"))).toEqual([]);
  });

  it("refuses excessive depth without treating a partial snapshot as unchanged", () => {
    const dir = temporary();
    let nested = dir;
    for (let n = 0; n <= FIXTURE_LIMITS.depth; n++) { nested = join(nested, "d"); mkdirSync(nested); }
    expect(() => fixtureInventory(dir)).toThrow(/depth exceeds 64/);
    expect(dirSha256(dir)).toBeNull();
    expect(snapshotPaths(dir, "empty-git")).toBeNull();
    expect(diffSnapshots(new Map(), snapshotPaths(dir, "empty-git"))).toBeNull();
  });

  it("reads a real project whole, stops enumeration at the entry bound and still skips existing tool-artifact trees", () => {
    const dir = temporary();
    const ignored = join(dir, "node_modules"); mkdirSync(ignored);
    for (let n = 0; n < 4_100; n++) writeFileSync(join(ignored, String(n)), "");
    expect(fixtureInventory(dir)).toHaveLength(4_100);
    expect(() => fixtureInventory(dir, undefined, { ...FIXTURE_LIMITS, entries: 4_000 })).toThrow("Selected fixture limit exceeded: more than 4000 entries. Select a smaller folder");
    expect(snapshotPaths(dir, "empty-git")).toEqual(new Map());
  }, 30_000);

  // Sparse files exercise the real stat-only rejection without allocating or reading their payload.
  it.skipIf(process.platform !== "linux")("rejects an oversized selected file before workspace copy or hashing", () => {
    const dir = temporary();
    sparse(join(dir, "large.bin"), FIXTURE_LIMITS.fileBytes + 1);
    expect(() => createWorkspace({ fixture: dir }, { specDir: dir })).toThrow(/Selected fixture limit exceeded/);
    expect(dirSha256(dir)).toBeNull();
    expect(snapshotPaths(dir, "empty-git")).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("rejects an oversized total even when every selected file fits", () => {
    const dir = temporary();
    for (let n = 0; n < 5; n++) sparse(join(dir, `${n}.bin`), FIXTURE_LIMITS.fileBytes);
    expect(() => fixtureInventory(dir)).toThrow(/total exceeds/);
    expect(() => createWorkspace({ fixture: dir }, { specDir: dir })).toThrow(/Selected fixture limit exceeded/);
  });
});
