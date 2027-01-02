import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Scenario } from "./spec.js";

export interface JudgeReference { file: string; sha256: string; text: string }
/** About as much as the largest models read at once, for all files of one scenario together. */
const LIMIT = 4 * 1024 * 1024;
const tooLarge = (file: string, size: number) =>
  new Error(`Judge reference ${file} has ${size} bytes; all selected files together may have ${LIMIT}. Select a smaller file or an excerpt.`);

/** Only explicitly selected local UTF-8 files are read. Never discover sibling files. */
export function resolveJudgeReferences(scenario: Scenario, specDir: string): JudgeReference[] {
  const selected = scenario.judgeReferences ?? [];
  if (!selected.length) return [];
  if (new Set(selected).size !== selected.length) throw new Error("Invalid judge reference selection: a file is named twice");
  const root = realpathSync(specDir);
  let total = 0;
  return selected.map(file => {
    if (!file || /[\\:\x00-\x1f]/.test(file) || file.startsWith("/") || file.split("/").some(part => !part || part === "." || part === "..")) throw new Error(`Unsafe judge reference: ${file}`);
    const path = realpathSync(resolve(root, file));
    const rel = relative(root, path);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) throw new Error(`Judge reference escapes specification directory: ${file}`);
    const info = statSync(path);
    if (!info.isFile()) throw new Error(`Judge reference must be a regular file: ${file}`);
    if (info.size > LIMIT) throw tooLarge(file, info.size);
    const bytes = readFileSync(path);
    total += bytes.length;
    if (total > LIMIT) throw total === bytes.length ? tooLarge(file, total)
      : new Error(`The selected judge references have more than ${LIMIT} bytes together, counted up to ${file}. Select fewer files or excerpts.`);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new Error(`Judge reference contains binary content: ${file}`);
    return { file, sha256: createHash("sha256").update(bytes).digest("hex"), text };
  });
}
