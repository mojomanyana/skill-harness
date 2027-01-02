import type { SanitizedArgs } from "./capture-trace-types.js";
import { firstChars } from "./util/text.js";

/**
 * A gate can only find what the trace holds, so a whole task and a whole written
 * file must fit. These bounds only keep a runaway value from filling the disk.
 */
export const MAX_VALUE_CHARS = 1_000_000;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 100;

const REDACTED = "[redacted]";
const SECRET_KEY = /^(.*[-_])?(password|passwd|secret|token|api[-_]?key|apikey|auth|authorization|credential|private[-_]?key|access[-_]?key|session[-_]?key)([-_].*)?$/i;
const QUOTED_SECRET_KEY_VALUE =
  /((["'])[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|auth|credential)[A-Za-z0-9_.-]*\2\s*:\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')/gi;

const SECRET_VALUE: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b([A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Z0-9_]*)\s*([:=])\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'`;,}\]]+)/gi,
  /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
];

export function redactText(input: string, homeDir?: string): string {
  let out = input;
  out = out.replace(QUOTED_SECRET_KEY_VALUE, (_m, prefix: string) => `${prefix}"${REDACTED}"`);
  out = out.replace(SECRET_VALUE[SECRET_VALUE.length - 1], `$1${REDACTED}@`);
  out = out.replace(SECRET_VALUE[SECRET_VALUE.length - 2], `$1$2${REDACTED}`);
  for (const re of SECRET_VALUE.slice(0, -2)) out = out.replace(re, REDACTED);
  if (homeDir && homeDir.length > 1) out = out.split(homeDir).join("~");
  return out;
}

export function truncate(input: string, max = MAX_VALUE_CHARS): string {
  if (input.length <= max) return input;
  const start = firstChars(input, max);
  return `${start}… [truncated ${input.length - start.length} chars]`;
}

export function redactArgs(args: unknown, homeDir?: string, depth = 0): SanitizedArgs {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return {};
  const out: SanitizedArgs = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    out[key] = redactValue(value, homeDir, depth);
  }
  return out;
}

function redactValue(value: unknown, homeDir: string | undefined, depth: number): unknown {
  if (typeof value === "string") return truncate(redactText(value, homeDir));
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (depth >= MAX_DEPTH) return "[nested]";
  if (Array.isArray(value)) {
    const entries = value.slice(0, MAX_ENTRIES).map((v) => redactValue(v, homeDir, depth + 1));
    return value.length > MAX_ENTRIES ? [...entries, `… [truncated ${value.length - MAX_ENTRIES} entries]`] : entries;
  }
  if (typeof value === "object") return redactArgs(value, homeDir, depth + 1);
  return String(value);
}
