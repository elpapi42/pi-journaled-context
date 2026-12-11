import { existsSync, readFileSync } from "node:fs";
import type { CompactionSettings } from "@earendil-works/pi-durable";

/** Every tunable of the memory system. Token counts are estimates, as pi-ai estimates them. */
export type MemoryConfig = {
  /**
   * Pi Durable's own compaction settings, with Pi Durable's meaning. The extension writes them to every conversation
   * that selects it, unchanged, and computes nothing from them. It applies its edits where they make Pi Durable
   * start a compaction (above the model's window minus `reserveTokens`, or `backgroundTokens` earlier when that is
   * set), and it never compresses or removes the recent `keepRecentTokens`. Left out, nothing is written and the
   * settings of the harness apply.
   */
  compaction?: CompactionSettings;
  /** New activity that closes a span and starts a fork run. */
  spanTokens: number;
  /** Ceiling of one journal entry, at any rank. */
  journalEntryTokens: number;
  /** Ceiling of one compressed tool result. */
  compressedTextTokens: number;
  /** A compressed text may be at most this share of the original. */
  compressedTextRatio: number;
  /** A tool result below this size is not worth compressing; a fork run is told to leave it. */
  shortResultTokens: number;
  /** Most journal entries one rank may hold. */
  rankSize: number;
  /** How many of a rank's oldest journal entries fold into one of the next rank. */
  foldSize: number;
  /** Most raw history one recall answer returns. */
  recallPageTokens: number;
  /** Turns a fork run may take. */
  forkTurnLimit: number;
  /**
   * Above this context size, what is pending is applied once the provider's prompt cache has expired while the
   * conversation is idle, so the edits cost no cache. 0 turns it off: then edits are applied only at Pi Durable's line.
   */
  softLineTokens: number;
  /** No fork run starts while the context is smaller than this. Spans still close; a later fork run covers them. 0: always. */
  prepareFromTokens: number;
  /**
   * How long the provider keeps the prompt cache after a request, when the model catalog does not say. The catalog's
   * value (`promptCache`, short or long as the harness's `cacheRetention`) is used when it has one, and an entry of
   * `cacheLifetimeByModel` for the exact `provider/model` before both.
   */
  cacheLifetimeMs: number;
  cacheLifetimeByModel: Record<string, number>;
  /** An idle conversation's open span closes, and its fork run starts, this long before the cache would expire. */
  prepareMarginMs: number;
  /** The cold apply waits this long after the cache would expire. */
  coldMarginMs: number;
  /**
   * Offer the memory tools only to codemode scripts, not to the model directly. For setups where every tool is
   * reached through codemode.
   */
  codemodeOnly: boolean;
  /**
   * Whether a prompt section lists the tools, with their declarations for scripts. Off by default: code mode's own
   * section lists the `memory` namespace, and scripts read the declarations with `api()`. On for a host whose code mode
   * leaves each extension to list its own tools.
   */
  describeTools: boolean;
};

export const DEFAULT_CONFIG: MemoryConfig = {
  describeTools: false,
  spanTokens: 20_000,
  journalEntryTokens: 300,
  compressedTextTokens: 300,
  compressedTextRatio: 0.5,
  shortResultTokens: 200,
  rankSize: 30,
  foldSize: 10,
  recallPageTokens: 20_000,
  forkTurnLimit: 16,
  softLineTokens: 0,
  prepareFromTokens: 0,
  cacheLifetimeMs: 300_000,
  cacheLifetimeByModel: {},
  prepareMarginMs: 30_000,
  coldMarginMs: 15_000,
  codemodeOnly: false,
};

const POLICY_NUMBERS = ["reserveTokens", "keepRecentTokens", "backgroundTokens"] as const;

/** One level of compaction settings: the fields Pi Durable knows, each only when it has a value Pi Durable accepts. */
function policyFields(value: unknown): Omit<CompactionSettings, "modelOverrides"> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const fields: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number } = {};
  if (typeof given.enabled === "boolean") fields.enabled = given.enabled;
  for (const key of POLICY_NUMBERS) {
    const number = given[key];
    if (typeof number === "number" && Number.isSafeInteger(number) && number >= 0) fields[key] = number;
  }
  return fields;
}

/**
 * The `compaction` block as Pi Durable takes it. A field of the wrong type, or a token count that is not an integer
 * 0 or more, is left out, as is a model override that is not an object. `undefined` when the block is not an object.
 */
export function resolveCompaction(value: unknown): CompactionSettings | undefined {
  const general = policyFields(value);
  if (general === undefined) return undefined;
  const overrides = (value as { modelOverrides?: unknown }).modelOverrides;
  if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) return general;
  const modelOverrides: Record<string, Omit<CompactionSettings, "modelOverrides">> = {};
  for (const [model, override] of Object.entries(overrides as Record<string, unknown>)) {
    const fields = policyFields(override);
    if (fields !== undefined) modelOverrides[model] = fields;
  }
  return { ...general, modelOverrides };
}

/**
 * `overrides` over the defaults. A value of the wrong type, or a number that is not positive and finite, is ignored.
 * `compaction` is Pi Durable's block and is taken as `resolveCompaction()` reads it.
 */
export function resolveConfig(overrides: Partial<Record<keyof MemoryConfig, unknown>> = {}): MemoryConfig {
  const config: MemoryConfig = { ...DEFAULT_CONFIG };
  const compaction = resolveCompaction(overrides.compaction);
  if (compaction !== undefined) config.compaction = compaction;
  const numbers = config as unknown as Record<string, number | boolean>;
  for (const key of Object.keys(DEFAULT_CONFIG) as Exclude<keyof MemoryConfig, "compaction">[]) {
    const value = overrides[key];
    if (key === "cacheLifetimeByModel") {
      config.cacheLifetimeByModel = lifetimes(value);
    } else if (typeof DEFAULT_CONFIG[key] === "boolean") {
      if (typeof value === "boolean") numbers[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      numbers[key] = value;
    }
  }
  // A fold must leave the rank at or under its limit, and must fold at least two entries.
  config.foldSize = Math.max(2, Math.min(Math.floor(config.foldSize), Math.floor(config.rankSize)));
  config.compressedTextRatio = Math.min(config.compressedTextRatio, 1);
  return config;
}

/** The per-model cache lifetimes: each a positive, finite number of milliseconds, the rest left out. */
function lifetimes(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, ms]) => typeof ms === "number" && Number.isFinite(ms) && ms > 0)) as Record<string, number>;
}

/** Read the optional settings file, `<workspace>/.hpi/pi-journaled-context.json`. A missing or unreadable file gives the defaults. */
export function loadConfig(file: string): MemoryConfig {
  if (!existsSync(file)) return resolveConfig();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return resolveConfig(typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {});
  } catch {
    return resolveConfig();
  }
}
