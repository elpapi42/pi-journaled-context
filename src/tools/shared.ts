import type { ToolExecutionResult } from "@earendil-works/pi-durable";

type Structured = NonNullable<ToolExecutionResult["structuredOutput"]>;

/** An answer: the text for a model that calls the tool directly, the object for scripts. */
export const result = (text: string, structuredOutput: Structured): ToolExecutionResult => ({ output: [{ type: "text", text }], structuredOutput });

/**
 * A refusal. It always says why, so the caller can correct itself. It keeps the tool's object, with `error` saying
 * why, so a script receives the object and reads `error` instead of ending.
 */
export const failure = (error: string, empty: { readonly [key: string]: Structured }): ToolExecutionResult => ({
  output: [{ type: "text", text: error }],
  structuredOutput: { ...empty, error },
  isError: true,
});

/** A JSON Schema object with every property required. */
export function parameters(properties: Record<string, object>, optional: readonly string[] = []) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
    additionalProperties: false,
  } as const;
}

export const idParameter = (description: string) => ({ type: "integer", description });

/** An id argument as a number; models sometimes send it as a string. */
export function toId(value: unknown): number {
  const id = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(id) ? id : Number.NaN;
}

/** The outcome of one item of a batched call. */
export type ItemResult = { ok: boolean; text: string };
export const done = (text: string): ItemResult => ({ ok: true, text });
export const refused = (text: string): ItemResult => ({ ok: false, text });

/**
 * One answer for a batch: a line per item in the text, an object per item for scripts, each with the id it was asked
 * for (`null` when that was not a number). It is an error only when every item was refused.
 */
export function batchAnswer(ids: readonly number[], results: readonly ItemResult[]): ToolExecutionResult {
  if (results.length === 0) return failure("`items` is empty. Pass at least one item.", { results: [] });
  const text = results.map((item) => (item.ok ? item.text : `Refused: ${item.text}`)).join("\n");
  const structured = { results: results.map((item, i) => ({ id: Number.isNaN(ids[i]!) ? null : ids[i]!, done: item.ok, note: item.text })) };
  return results.some((item) => item.ok) ? result(text, structured) : { ...result(text, structured), isError: true };
}

/** The `items` argument as a list of objects; a single object is accepted as a list of one. */
export function toItems(value: unknown): Record<string, unknown>[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
}
