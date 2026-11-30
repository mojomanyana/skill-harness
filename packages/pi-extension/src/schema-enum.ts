import { Type } from "typebox";

/**
 * A string enum in the shape Pi's own `StringEnum` emits (`{"type":"string","enum":[...]}`), which
 * Pi's argument validator checks like a union of literals. A union of literals spells
 * `{"type":"string","const":...}` once per value and costs about twice the model-visible text.
 */
export function stringEnum<const T extends string>(values: readonly T[], options: { description?: string } = {}) {
  return Type.Unsafe<T>({ type: "string", enum: [...values], ...options });
}
