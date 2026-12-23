import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { main } from "../src/cli.js";

test("harvest refuses session arguments, accepts only an exercise ID and prints no local context", async () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "harvest-private-"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const cmd = ["harvest", "change-of-scope", "--out", root];
    for (const extra of ["--turn-json", "--prompt", "--notes", "--id", "--name", "--turn-index", "--out", "--unique"]) {
      await expect(main([...cmd, extra, "private"])).rejects.toThrow(/Use skill-harness harvest/);
    }
    await expect(main(["harvest", "--turn-json", "-", "--out", root])).rejects.toThrow();
    await expect(main(["harvest", "private.jsonl", "--out", root])).rejects.toThrow(/supported synthetic exercise/);
    expect(readdirSync(root)).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    for (const reused of [false, true]) {
      await main([...cmd, "--json"]);
      expect(log).toHaveBeenLastCalledWith(JSON.stringify({ scenarioId: "change-of-scope", reused }));
    }
  } finally {
    log.mockRestore();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
