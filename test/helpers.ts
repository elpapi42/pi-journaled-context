import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { CompactionTask, createRegistry, defineExtension, defineTool, Harness, hook, MemoryStorage, type Conversation, type EntryRecord, type PromptSection } from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createMemoryExtension, LedgerDoc, type Ledger, type MemoryConfig } from "../src/index.ts";
import { estimateContext } from "../src/pi.ts";

export const ctx = BACKGROUND_CONTEXT;

/** The context window of the test model, as pi-ai's faux provider declares it. */
export const WINDOW = 128_000;

/**
 * Pi Durable compaction settings that put its line at `line` tokens for the test model and keep `keepRecentTokens`
 * as they are: `reserveTokens` is counted down from the window, and the early background start is off.
 */
export const lineAt = (line: number, keepRecentTokens: number) => ({ reserveTokens: WINDOW - line, keepRecentTokens, backgroundTokens: 0 });
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Plain text of one provider-facing message. */
export function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : part.type === "toolCall" ? `[call ${part.name}]` : "")).join("\n");
}

/** A tool that returns a long, deterministic text, to give the conversation volume. */
export const lookup = defineTool({
  name: "lookup",
  description: "Look up the numbered facts of a topic.",
  parameters: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"], additionalProperties: false },
  replay: "safe",
  execute: async (args) => ({
    output: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `Fact ${i + 1} about ${(args as { topic: string }).topic}: the value is ${(i * 37) % 100}.`).join("\n") }],
  }),
});

export type Responder = (messages: readonly Message[], request: number) => AssistantMessage;

/** What a scripted fork does in its maintenance run. Each function gets the provider-facing messages. */
export type ForkScript = (messages: readonly Message[], instruction: string) => { name: string; args: Record<string, unknown> }[];

const MAINTENANCE = "<memory-maintenance>";
export const headerIds = (messages: readonly Message[], role: Message["role"]) =>
  messages.filter((message) => message.role === role).map((message) => Number(/<entry id="(\d+)"/.exec(textOf(message))?.[1])).filter((id) => !Number.isNaN(id));

/**
 * The model of the tests. A user message "lookup <topic>" makes it call the lookup tool and then answer,
 * "chain <topic> <topic> ..." makes it look the topics up one after the other in one run, a tool round each, and
 * "call <tool> <json>" makes it call that tool; any other message gets a short answer. In a maintenance run it makes the calls `fork` returns, then says done. A tool answer
 * that says a journal entry of a higher rank is now due makes it write that one.
 */
export function scriptedModel(fork: ForkScript): Responder {
  return (messages) => {
    const last = messages[messages.length - 1]!;
    const users = messages.filter((message) => message.role === "user");
    const lastUser = users[users.length - 1];
    const instruction = lastUser === undefined ? "" : textOf(lastUser);
    const maintenance = instruction.includes(MAINTENANCE);
    // A chain goes on until every topic has its result. A journal entry may appear after the request meanwhile.
    const chainAt = maintenance ? -1 : messages.findLastIndex((message) => message.role === "user" && /^(?:<entry [^>]*>\n?)?chain /.test(textOf(message)));
    if (chainAt >= 0 && !messages.slice(chainAt + 1).some((message) => message.role === "assistant" && !textOf(message).includes("[call"))) {
      const topics = textOf(messages[chainAt]!).replace(/^<entry [^>]*>\n?/, "").split(/\s+/).slice(1);
      const results = messages.slice(chainAt + 1).filter((message) => message.role === "toolResult").length;
      if (results < topics.length) return fauxAssistantMessage(fauxToolCall("lookup", { topic: topics[results]! }), { stopReason: "toolUse" });
      return fauxAssistantMessage("Every topic of the chain was looked up.");
    }
    if (last.role === "toolResult") {
      const due = maintenance ? /Journal entry (\d+) of rank \d+ is now due/.exec(textOf(last)) : null;
      if (due !== null) {
        return fauxAssistantMessage(fauxToolCall("jcm_journal", { id: Number(due[1]), text: "Earlier spans looked up several topics; all lookups succeeded." }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(maintenance ? "done" : "The lookup returned forty facts.");
    }
    if (maintenance) {
      const calls = fork(messages, instruction);
      if (calls.length === 0) return fauxAssistantMessage("done");
      return fauxAssistantMessage(calls.map((call) => fauxToolCall(call.name, call.args as never)), { stopReason: "toolUse" });
    }
    const call = /call (\w+) (\{.*\})/s.exec(textOf(last));
    if (call !== null) return fauxAssistantMessage(fauxToolCall(call[1]!, JSON.parse(call[2]!)), { stopReason: "toolUse" });
    const topic = /lookup (\w+)/.exec(textOf(last))?.[1];
    if (topic !== undefined) return fauxAssistantMessage(fauxToolCall("lookup", { topic }), { stopReason: "toolUse" });
    return fauxAssistantMessage("Understood.");
  };
}

/** Every conversation of the harness but the root: the forks, each with the entry it was made at. */
export async function forks(t: { root: Conversation }) {
  const all = await t.root.commit(async (tx) => [...(await tx.scanConversations({}, 200)).items], ctx);
  return all.filter((conversation) => conversation.id !== t.root.id);
}

/** One call of Pi Durable's `beforeCompact` hook, as an extension selected before the memory extension sees it. */
export type Firing = { conversationId: number; reason: string; entries: number };

export async function setup(config: Partial<MemoryConfig>, respond: Responder, options: { codemode?: boolean; sections?: PromptSection[] } = {}) {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const requests: Message[][] = [];
  /** The system messages of every request, as one text each. */
  const systems: string[] = [];
  let count = 0;
  faux.setResponses(Array.from({ length: 400 }, () => (context: { messages: Message[] }) => {
    const messages = context.messages.filter((message) => message.role !== "system");
    systems.push(JSON.stringify(context.messages.filter((message) => message.role === "system")));
    requests.push(messages);
    return respond(messages, count++);
  }));
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-tools", tools: [lookup], ...(options.sections === undefined ? {} : { sections: options.sections }) }));
  if (options.codemode) registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox() }));
  // An extension that only wants to know about compactions: selected before the memory extension, it decides nothing.
  const firings: Firing[] = [];
  registry.install(defineExtension({
    name: "compaction-observer",
    hooks: [hook(CompactionTask, { beforeCompact: (compaction, api) => { firings.push({ conversationId: api.conversationId, reason: compaction.reason, entries: compaction.entries.length }); return undefined; } })],
  }));
  // These tests measure the prompt and its tokens without the tool list; test/section.test.ts covers the list.
  const memory = createMemoryExtension({ describeTools: false, ...config });
  registry.install(memory);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: faux.provider.id, modelId: faux.provider.getModels()[0]!.id } } });

  const say = async (text: string) => {
    const settled = await (await root.submit({ type: "input", content: text }, ctx)).wait(ctx);
    await harness.waitForIdle(ctx);
    return settled.status;
  };
  const ledger = async (conversation: Conversation = root) => (await harness.snapshot(LedgerDoc, conversation.id, ctx)) as Ledger;
  const entries = async (): Promise<EntryRecord[]> =>
    root.commit(async (tx) => [...(await tx.scanEntries({ conversationId: root.id, order: "ascending" }, 2000)).items], ctx);
  /** What the model would be sent now, without the system message, as text per message. */
  const context = async () => (await root.context(ctx)).messages.filter((message) => message.role !== "system").map((message) => `${message.role}: ${textOf(message)}`);
  /** Wait until background work (fork runs) has settled. */
  const settle = async (ms = 4000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      await harness.waitForIdle(ctx);
      const state = await ledger();
      if (!state.run.active) return;
      await sleep(20);
    }
    throw new Error("the fork run did not finish in time");
  };
  /** Take the extension out of the conversation, and put it back, as when it is enabled for an existing conversation. */
  const disable = () => root.configure({ extensions: { remove: [memory] } }, ctx);
  const enable = () => root.configure({ extensions: null }, ctx);
  /** The size of the context as Pi Durable counts it before a request. */
  const size = async () => estimateContext(await root.context(ctx));
  return { harness, root, say, ledger, entries, context, settle, requests, systems, firings, size, disable, enable, close: () => harness.close(ctx) };
}
