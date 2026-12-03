import type { Message } from "@earendil-works/pi-ai";
import { AgentDoc, CompactionTask, GenerationTask, hook, hookTask, ToolTask, type CompactionSettings, type ContextView, type Cursor, type EntryRecord, type HookApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { MemoryConfig } from "./config.ts";
import { asEntryId, hasPending, isMemoryKind, LedgerDoc, type Ledger } from "./ledger.ts";
import { compactionPolicy, estimateContext, settingsKey, triggerPoint } from "./pi.ts";
import { withHeaders } from "./render.ts";
import type { memoryTasks } from "./tasks.ts";
import { entryTokens } from "./tokens.ts";
import { MEMORY_TOOL_NAMES } from "./tools/index.ts";
import { entryRole, staleSystemPrompt } from "./view.ts";

/** The tool a model calls to run a codemode script. Scripts run by a worker fork may only reach the memory tools. */
const CODEMODE_TOOL = "codemode";

/**
 * The context the request was built from. In Pi Durable 1.5 the object a hook receives is the task's runtime, which
 * has `context()`, but the documented hook interface does not list it. When it is missing, the same mapping is built
 * from the raw history, which the interface does offer.
 */
async function requestView(api: HookApi, context: Context): Promise<Pick<ContextView, "head" | "entries" | "contributions" | "messages">> {
  const runtime = api as HookApi & { context?: (id: HookApi["conversationId"], context: Context) => Promise<ContextView> };
  if (typeof runtime.context === "function") return runtime.context(api.conversationId, context);
  const entries: EntryRecord[] = [];
  let cursor;
  do {
    const page = await api.entries({ order: "ascending" }, 500, cursor, context);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  const contributions = entries.map((entry): readonly Message[] => entry.model ?? []);
  return { head: undefined, entries, contributions, messages: contributions.flat() };
}

async function ledgerOf(api: HookApi, context: Context): Promise<Ledger | undefined> {
  return (await api.snapshot(LedgerDoc, api.conversationId, context)) as Ledger | undefined;
}

/**
 * Whether the tick has something to do after this tool round. Most rounds it has not, and then no task is started,
 * so a round costs a few reads. It has when the conversation does not hold the extension's `compaction` block yet,
 * when the open span is large enough to close, or when edits are pending and the context is above the size where
 * Pi Durable starts a compaction. A span whose fork run wrote no journal entry is not a reason: that run is started
 * again at the end of the run or with the next span, not after every tool round.
 */
async function tickDue(api: HookApi, ledger: Ledger | undefined, config: MemoryConfig, context: Context): Promise<boolean> {
  if (ledger === undefined || ledger.counted === 0) return true;
  const agent = await api.snapshot(AgentDoc, api.conversationId, context);
  if (config.compaction !== undefined && settingsKey(agent?.compaction) !== settingsKey(config.compaction)) return true;

  let tokens = ledger.open.tokens;
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ minEntryId: asEntryId(ledger.counted + 1), order: "ascending" }, 200, cursor, context);
    for (const entry of page.items) {
      if (!isMemoryKind(entry.kind) && entryRole(entry) !== "other") tokens += entryTokens(entry);
    }
    if (tokens >= config.spanTokens) return true;
    cursor = page.next;
  } while (cursor !== undefined);

  if (agent?.model === undefined) return false;
  const view = await requestView(api, context);
  if (!hasPending(ledger) && !staleSystemPrompt(view)) return false;
  // The settings of the harness are on the object a hook receives in Pi Durable 1.6, though the documented hook
  // interface does not list them. Without them Pi Durable's defaults stand in, as they do in a harness that sets none.
  const harness = (api as HookApi & { settings?: { compaction?: CompactionSettings } }).settings?.compaction;
  const policy = compactionPolicy(harness, agent.model, config.compaction ?? agent.compaction);
  const line = triggerPoint(policy, api.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow);
  return line !== undefined && estimateContext(view) > line;
}

export function memoryHooks(tasks: ReturnType<typeof memoryTasks>, config: MemoryConfig) {
  return [
    hook(GenerationTask, {
      // Headers are added to every request from the committed context, so the same entries always render the same.
      beforeRequest: async (request, api, context) => {
        const [view, ledger] = await Promise.all([requestView(api, context), ledgerOf(api, context)]);
        return { messages: withHeaders(request.messages, view as ContextView, ledger) };
      },
      // After a tool round and at the end of a run, spans close, fork runs start and pending edits are applied. A
      // worker fork runs none of it. After a round the tick is started only when it has something to do; when that
      // cannot be told, it is started.
      afterTools: async (_assistant, _results, api, context) => {
        const ledger = await ledgerOf(api, context);
        if (ledger?.worker !== undefined) return undefined;
        let due = true;
        try {
          due = await tickDue(api, ledger, config, context);
        } catch {
          due = true;
        }
        return due ? { tasks: [hookTask(tasks.Tick, {})] } : undefined;
      },
      afterRun: async (_run, api, context) => {
        if ((await ledgerOf(api, context))?.worker !== undefined) return undefined;
        return { tasks: [hookTask(tasks.Tick, {})] };
      },
    }),
    // Pi Durable starts a compaction when the context passes the size its settings name. Its own compaction would
    // replace the old part with one summary; the tick has applied the prepared edits instead by then. The decision
    // comes last in the chain: Pi Durable asks no extension after the first one that decides, so an extension that
    // only wants to know about the compaction is selected before this one and returns nothing.
    hook(CompactionTask, { beforeCompact: () => ({ kind: "decline" as const }) }),
    hook(ToolTask, {
      // A worker fork is a copy of the agent with all of its tools. It must not act on the world.
      beforeTool: async (call, api, context) => {
        if ((await ledgerOf(api, context))?.worker === undefined) return undefined;
        if (MEMORY_TOOL_NAMES.has(call.name)) return undefined;
        if (call.name === CODEMODE_TOOL && call.parent === undefined) return undefined;
        return { block: `This is a memory maintenance run. Only the memory tools are available here; "${call.name}" was not run.` };
      },
    }),
  ];
}
