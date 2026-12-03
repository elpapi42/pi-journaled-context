import type { Message } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy, type CompactionSettings, type ContextView } from "@earendil-works/pi-durable";

/**
 * Pi Durable's own compaction rules, copied: which settings apply to a conversation, how large it counts the context,
 * and at which size it starts a compaction. Pi Durable exports the types of these but not the functions
 * (`harness/compaction.js` and `harness/generation.js`, version 1.6.0, unchanged in 1.8.0). The extension must reach the same numbers as
 * Pi Durable does, because it applies its edits at the size where Pi Durable starts a compaction.
 */

type Model = { readonly provider: string; readonly modelId: string };

/** Pi Durable's `compactionPolicy()`: the settings for `model` in a conversation, field by field. */
export function compactionPolicy(harness: CompactionSettings | undefined, model: Model, conversation: CompactionSettings | undefined): CompactionPolicy {
  const key = `${model.provider}/${model.modelId}`;
  const { modelOverrides, ...general } = { ...DEFAULT_COMPACTION_POLICY, ...harness };
  const conversationModel = conversation?.modelOverrides?.[key];
  const layers = [conversationModel, modelOverrides?.[key], conversation];
  const field = <K extends keyof CompactionPolicy>(name: K): CompactionPolicy[K] =>
    (layers.find((layer) => layer?.[name] !== undefined)?.[name] ?? general[name]) as CompactionPolicy[K];
  return {
    enabled: conversationModel?.enabled ?? (conversation?.enabled === false ? false : field("enabled")),
    reserveTokens: field("reserveTokens"),
    keepRecentTokens: field("keepRecentTokens"),
    backgroundTokens: field("backgroundTokens"),
  };
}

/**
 * Pi Durable's `estimateContext()`: the usage the provider reported for the newest assistant message after the head
 * marker, plus estimates of the messages after it; without one, estimates of every message.
 */
export function estimateContext(view: Pick<ContextView, "head" | "entries" | "contributions" | "messages">, extra: readonly Message[] = []): number {
  let measured: Message | undefined;
  const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
  for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
    if (view.entries[index]!.id <= after) continue;
    measured = view.contributions[index]!.findLast((message) => message.role === "assistant" && calculateContextTokens(message.usage) > 0);
  }
  const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
  let tokens = measured === undefined || measured.role !== "assistant" ? 0 : calculateContextTokens(measured.usage);
  for (const message of view.messages.slice(from)) tokens += estimateMessageTokens(message);
  for (const message of extra) tokens += estimateMessageTokens(message);
  return tokens;
}

/**
 * The context size above which Pi Durable starts a compaction before a request: the background point when it is
 * set, otherwise the blocking point. `undefined` when automatic compaction is off or the window is not known.
 */
export function triggerPoint(policy: CompactionPolicy, contextWindow: number | undefined): number | undefined {
  if (!policy.enabled || contextWindow === undefined || contextWindow <= 0) return undefined;
  const blocking = contextWindow - policy.reserveTokens;
  return policy.backgroundTokens > 0 ? blocking - policy.backgroundTokens : blocking;
}

/** Compaction settings as one text, with the keys in order, to tell whether two are the same. */
export function settingsKey(settings: CompactionSettings | undefined): string {
  const ordered = (value: unknown): unknown =>
    typeof value !== "object" || value === null
      ? value
      : Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]));
  return JSON.stringify(ordered(settings ?? null));
}
