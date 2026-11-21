import { AgentDoc, type ConversationId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import type { MemoryConfig } from "./config.ts";
import { asEntryId, type Ledger } from "./ledger.ts";
import { compactionPolicy } from "./pi.ts";
import { entryTokens } from "./tokens.ts";
import { toolCalls, toolResultMessage } from "./view.ts";

/**
 * Reads of a conversation's raw history inside a commit. Tools have no context view, so they answer their questions
 * from the original entries and from the ledger.
 */

/** One entry of the conversation's history, or `undefined` when it has none with that id. */
export async function findEntry(tx: Tx, owner: ConversationId, id: number): Promise<EntryRecord | undefined> {
  if (!Number.isInteger(id) || id <= 0) return undefined;
  const page = await tx.scanEntries({ conversationId: owner, minEntryId: asEntryId(id), maxEntryId: asEntryId(id) }, 1);
  return page.items[0];
}

/** Entries of an inclusive id range, oldest first. */
export async function entriesBetween(tx: Tx, owner: ConversationId, first: number, last: number, limit = 100_000): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  if (last < first) return entries;
  let cursor;
  do {
    const page = await tx.scanEntries({ conversationId: owner, minEntryId: asEntryId(first), maxEntryId: asEntryId(last), order: "ascending" }, 200, cursor);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined && entries.length < limit);
  return entries;
}

/** The assistant entry whose tool call a result answers. */
export async function ownerOfResult(tx: Tx, owner: ConversationId, result: EntryRecord): Promise<EntryRecord | undefined> {
  const callId = toolResultMessage(result)?.toolCallId;
  if (callId === undefined || result.id <= 1) return undefined;
  let cursor;
  let scanned = 0;
  do {
    const page = await tx.scanEntries({ conversationId: owner, maxEntryId: asEntryId(result.id - 1), order: "descending" }, 100, cursor);
    for (const entry of page.items) if (toolCalls(entry).some((call) => call.id === callId)) return entry;
    scanned += page.items.length;
    cursor = page.next;
  } while (cursor !== undefined && scanned < 2000);
  return undefined;
}

/** The result entries of an assistant entry's tool calls. Results follow their entry, before the next assistant entry. */
export async function resultsOfEntry(tx: Tx, owner: ConversationId, assistant: EntryRecord): Promise<EntryRecord[]> {
  const callIds = new Set(toolCalls(assistant).map((call) => call.id));
  const results: EntryRecord[] = [];
  if (callIds.size === 0) return results;
  let cursor;
  do {
    const page = await tx.scanEntries({ conversationId: owner, minEntryId: asEntryId(assistant.id + 1), order: "ascending" }, 200, cursor);
    for (const entry of page.items) {
      const callId = toolResultMessage(entry)?.toolCallId;
      if (callId !== undefined && callIds.has(callId)) results.push(entry);
    }
    cursor = results.length >= callIds.size ? undefined : page.next;
  } while (cursor !== undefined);
  return results;
}

/**
 * Record, for every pending removal that does not say it yet, which tool results leave with it. A fork run is told
 * these, so it does not write a compression for a result that is on its way out.
 */
export async function recordRemovalResults(tx: Tx, owner: ConversationId, ledger: Ledger): Promise<void> {
  for (const id of Object.keys(ledger.removals)) {
    // Read and written through the ledger itself: a change to a value taken out of the document is not tracked.
    const removal = ledger.removals[id]!;
    if (removal.applied || removal.results !== undefined) continue;
    const entry = await findEntry(tx, owner, Number(id));
    ledger.removals[id]!.results = entry === undefined ? [] : (await resultsOfEntry(tx, owner, entry)).map((result) => result.id);
  }
}

/**
 * The recent part of a conversation that is never compressed or removed: Pi Durable's `keepRecentTokens` for the
 * conversation's model, from the extension's `compaction` block or else from what the conversation has stored. A
 * tool cannot read the settings of the harness, so Pi Durable's defaults stand in for them.
 */
export async function keepRecentOf(tx: Tx, owner: ConversationId, config: MemoryConfig): Promise<number> {
  const agent = await tx.doc(AgentDoc, owner);
  return compactionPolicy(undefined, agent.model ?? { provider: "", modelId: "" }, config.compaction ?? agent.compaction).keepRecentTokens;
}

/**
 * The cut point from raw history, for a conversation that uses the memory tools itself. It counts the original size
 * of each entry, which is what the recent part holds.
 */
export async function cutFromHistory(tx: Tx, owner: ConversationId, keepRecentTokens: number): Promise<number> {
  let kept = 0;
  let oldest = 0;
  let cursor;
  do {
    const page = await tx.scanEntries({ conversationId: owner, order: "descending" }, 200, cursor);
    for (const entry of page.items) {
      oldest = entry.id;
      kept += entryTokens(entry);
      if (kept >= keepRecentTokens) return entry.id;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return oldest;
}
