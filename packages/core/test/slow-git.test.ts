import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createWorkspace } from "../src/workspace.js";

// What Node throws when Git needs longer than it may, as it can for a fixture of 20,000 files on Windows.
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: vi.fn(() => { throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }); }),
}));

it("says why a work folder could not be made in time, and what helps", () => {
  expect(() => createWorkspace("empty-git", { specDir: "/" })).toThrow("Git needed more than 30 seconds to take over the files of the fixture, so it was stopped. Use a fixture with fewer files");
  expect(execFileSync).toHaveBeenCalledOnce();
});
