// These tests mock spawn("pi", ...). A Windows shim must never turn that
// request into a launch of the machine's installed Node/Pi pair.
import { vi } from "vitest";
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, existsSync: (path: Parameters<typeof fs.existsSync>[0]) =>
    !/(?:^|[\\/])pi\.(?:cmd|exe)$/i.test(String(path)) && fs.existsSync(path) };
});
