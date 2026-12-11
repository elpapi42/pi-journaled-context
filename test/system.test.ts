import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextView, Conversation, EntryRecord, PromptSection } from "@earendil-works/pi-durable";
import { cutPoint } from "../src/view.ts";
import { ctx, headerIds, lineAt, scriptedModel, setup, textOf, type ForkScript } from "./helpers.ts";

/** Prompt sections whose text a test changes between runs. `extra` starts absent, so adding it changes the order. */
function prompt() {
  const text: Record<string, string | undefined> = { rules: "Rule one. ".repeat(60), extra: undefined, tail: "Tail section." };
  const sections: PromptSection[] = ["rules", "extra", "tail"].map((key) => ({ key, render: () => text[key] }));
  return { text, sections };
}

const journalOnly: ForkScript = (_messages, instruction) =>
  [...instruction.matchAll(/^- journal entry (\d+), rank \d+:/gm)].map((match) => ({ name: "jcm_journal", args: { id: Number(match[1]), text: `Span ${match[1]}: a lookup was run.` } }));

/** Journals every span, and removes the oldest user message below the cut. */
const removingFork: ForkScript = (messages, instruction) => {
  const cut = Number(/id lower than (\d+)/.exec(instruction)?.[1]);
  const calls = journalOnly(messages, instruction);
  const user = headerIds(messages.slice(0, -1), "user").find((id) => id < cut);
  if (user !== undefined) calls.push({ name: "jcm_remove", args: { items: [{ id: user, reason: "answered" }] } });
  return calls;
};

const systemsOf = (view: ContextView) => view.messages.filter((message) => message.role === "system");
const compactions = (entries: EntryRecord[]) => entries.filter((entry) => entry.kind === "jcm.compaction");
const oldest = (entries: EntryRecord[]) => Math.min(...entries.map((entry) => entry.id));
/** A system message as the provider gets it, without the time it was written, which is not sent. */
const sent = (message: Message) => JSON.stringify({ ...message, timestamp: 0 });

/**
 * Change the prompt twice: once a section's text, once a new section in the middle. Since Pi Durable 1.9 each change
 * sends only what changed, so the context holds the baseline and two change entries.
 */
async function changePrompt(t: { say: (text: string) => Promise<unknown> }, text: Record<string, string | undefined>) {
  text.rules = "Rule two. ".repeat(60);
  await t.say("hello");
  text.extra = "Extra section.";
  await t.say("hello again");
}

test("a compaction drops the prompt changes collected since the start, and the next request leads with one current prompt", async () => {
  const { text, sections } = prompt();
  const t = await setup({ spanTokens: 600, compaction: lineAt(2600, 300) }, scriptedModel(removingFork), { sections });
  try {
    await t.say("lookup alpha");
    await changePrompt(t, text);
    await t.say("lookup beta");
    await t.settle();
    assert.equal(systemsOf(await t.root.context(ctx)).length, 3, "before: the baseline and two changes");
    assert.equal(compactions(await t.entries()).length, 0);

    await t.say("lookup gamma");
    await t.settle();
    const entries = await t.entries();
    const applied = compactions(entries);
    assert.equal(applied.length, 1);
    assert.ok(applied[0]!.edits !== undefined && applied[0]!.edits.length > 0, "it applied what was pending");
    assert.equal(applied[0]!.head, oldest(entries), "and is a head marker at the start of the context");

    const view = await t.root.context(ctx);
    const systems = systemsOf(view);
    assert.equal(systems.length, 1, "one system message is left");
    assert.equal(view.messages[0], systems[0], "and it leads");
    assert.deepEqual(Object.keys(systems[0]!.sections ?? {}), ["rules", "extra", "tail"], "with the current sections in order");
    assert.match(String(systems[0]!.sections?.rules), /Rule two/);
    assert.ok(view.messages.some((message) => message.role === "user" && textOf(message).includes("lookup gamma")), "the conversation itself is still there");
    assert.equal(entries.filter((entry) => entry.kind === "pi.system").length, 4, "the three earlier entries stay in storage, only out of the context, beside the fresh baseline");
    assert.equal(JSON.parse(t.systems.at(-1)!).length, 1, "the last request carried one system message");

    // A fork run made after the marker sees the cleaned context too.
    const before = t.requests.length;
    await t.say("lookup delta");
    await t.say("lookup epsilon");
    await t.settle();
    const maintenance = t.requests.map((messages, index) => ({ messages, index })).filter(({ messages, index }) => index >= before && messages.some((message) => textOf(message).includes("<memory-maintenance>")));
    assert.ok(maintenance.length > 0, "a fork run ran after the compaction");
    for (const { index } of maintenance) assert.equal(JSON.parse(t.systems[index]!).length, 1, `fork request ${index} carried one system message`);
  } finally {
    await t.close();
  }
});

test("with no prompt change the rewritten prompt is the same, so the request starts with the same bytes", async () => {
  const { sections } = prompt();
  const t = await setup({ spanTokens: 600, compaction: lineAt(2100, 300) }, scriptedModel(removingFork), { sections });
  try {
    await t.say("lookup alpha");
    await t.say("lookup beta");
    await t.settle();
    const before = systemsOf(await t.root.context(ctx));
    assert.equal(before.length, 1);
    const requestsBefore = t.systems.length;
    await t.say("lookup gamma");
    await t.settle();
    const entries = await t.entries();
    assert.equal(compactions(entries).length, 1);
    assert.equal(compactions(entries)[0]!.head, oldest(entries));
    assert.equal(entries.filter((entry) => entry.kind === "pi.system").length, 2, "Pi Durable wrote a fresh baseline after the marker");
    const after = systemsOf(await t.root.context(ctx));
    assert.equal(after.length, 1);
    assert.equal(sent(after[0]!), sent(before[0]!), "the prompt and tools are the same as before");
    for (const json of t.systems.slice(requestsBefore)) {
      assert.deepEqual((JSON.parse(json) as Message[]).map(sent), [sent(before[0]!)], "every request carried the same single system message");
    }
  } finally {
    await t.close();
  }
});

test("above the line with nothing pending, a marker alone drops stale prompt changes, once", async () => {
  const { text, sections } = prompt();
  // The fork writes nothing, so nothing is ever pending.
  const t = await setup({ spanTokens: 100_000, compaction: lineAt(1800, 300) }, scriptedModel(() => []), { sections });
  try {
    await t.say("lookup alpha");
    await changePrompt(t, text);
    let entries = await t.entries();
    const applied = compactions(entries);
    assert.equal(applied.length, 1, "the tick at the end of the run wrote a marker");
    assert.equal(applied[0]!.edits, undefined, "with no edits");
    assert.equal(applied[0]!.head, oldest(entries));

    await t.say("thanks");
    await t.say("thanks again");
    entries = await t.entries();
    assert.equal(compactions(entries).length, 1, "no further marker once the prompt is clean, though the context stays above the line");
    // One system message is left. Since Pi Durable 1.9 the stale changes are small (only what changed), so the context
    // no longer shrinks much, and two more turns can outweigh them.
    assert.equal(systemsOf(await t.root.context(ctx)).length, 1);
  } finally {
    await t.close();
  }
});

test("after a reset the marker starts where the reset starts", async () => {
  const { text, sections } = prompt();
  const t = await setup({ spanTokens: 100_000, compaction: lineAt(1500, 300) }, scriptedModel(() => []), { sections });
  try {
    await t.say("lookup alpha");
    await t.root.reset("We looked up alpha. Continue.", ctx);
    await t.say("lookup beta");
    await changePrompt(t, text);
    const entries = await t.entries();
    const reset = entries.find((entry) => entry.kind === "pi.reset")!;
    const applied = compactions(entries);
    assert.ok(applied.length >= 1);
    assert.equal(applied.at(-1)!.head, reset.id, "the marker keeps the range the reset started");
    const view = await t.root.context(ctx);
    assert.ok(!view.messages.some((message) => textOf(message).includes("lookup alpha")), "what came before the reset stays out");
    assert.ok(view.messages.some((message) => textOf(message).includes("lookup beta")));
    await t.say("thanks");
    assert.equal(systemsOf(await t.root.context(ctx)).length, 1);
  } finally {
    await t.close();
  }
});

test("in a fork the marker can start in the parent's history, and nothing of it is lost", async () => {
  const { text, sections } = prompt();
  const t = await setup({ spanTokens: 100_000, compaction: lineAt(2100, 300) }, scriptedModel(() => []), { sections });
  try {
    await t.say("lookup alpha");
    const last = (await t.entries()).at(-1)!;
    const fork: Conversation = await t.root.fork(last.id, { ownership: { kind: "ownerless" } }, ctx);
    const say = async (content: string) => {
      await (await fork.submit({ type: "input", content }, ctx)).wait(ctx);
      await t.harness.waitForIdle(ctx);
    };
    await say("lookup beta");
    text.rules = "Rule two. ".repeat(60);
    await say("hello");
    text.extra = "Extra section.";
    await say("hello again");
    await say("thanks");
    const own = [...(await fork.commit(async (tx) => (await tx.scanEntries({ conversationId: fork.id, order: "ascending" }, 2000)).items, ctx))];
    const applied = own.filter((entry) => entry.kind === "jcm.compaction" && entry.conversationId === fork.id);
    assert.ok(applied.length >= 1, "the fork wrote a marker");
    assert.ok(applied[0]!.head! <= last.id, `it starts in the parent's history (${applied[0]!.head} <= ${last.id})`);
    const view = await fork.context(ctx);
    assert.ok(view.messages.some((message) => textOf(message).includes("lookup alpha")), "the parent's part is still in the context");
    assert.equal(systemsOf(view).length, 1);
    assert.equal(systemsOf(await t.root.context(ctx)).length, 1, "the parent is untouched");
  } finally {
    await t.close();
  }
});

test("a marker written in the middle of a run is followed by the fresh prompt before the next request, and results stay with their calls", async () => {
  const { text, sections } = prompt();
  const t = await setup({ spanTokens: 600, compaction: lineAt(2300, 300) }, scriptedModel(removingFork), { sections });
  try {
    await t.say("lookup alpha");
    await changePrompt(t, text);
    await t.settle();
    await t.say("chain beta gamma delta");
    await t.settle();
    const entries = await t.entries();
    const applied = compactions(entries);
    assert.ok(applied.length >= 1);
    const marker = applied[0]!;
    const answer = entries.findLast((entry) => entry.kind === "pi.assistant")!;
    assert.ok(marker.id < answer.id, "in the middle of the run");
    const next = entries.find((entry) => entry.id > marker.id && (entry.kind === "pi.assistant" || entry.kind === "pi.system"))!;
    assert.equal(next.kind, "pi.system", "Pi Durable wrote the baseline before the next request");
    const view = await t.root.context(ctx);
    assert.equal(systemsOf(view).length, 1);
    view.messages.forEach((message, index) => {
      if (message.role !== "toolResult") return;
      const owner = view.messages.slice(0, index).findLast((earlier) => earlier.role === "assistant");
      assert.ok(owner?.role === "assistant" && owner.content.some((part) => part.type === "toolCall" && part.id === message.toolCallId), "each result follows its call");
    });
  } finally {
    await t.close();
  }
});

test("the cut point skips the head marker, which Pi Durable puts first", () => {
  const entry = (id: number, kind = "pi.user") => ({ id, kind, conversationId: 1 }) as unknown as EntryRecord;
  const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
  const view = {
    head: { id: 50, head: 10 },
    entries: [entry(50, "jcm.compaction"), entry(10), entry(20)],
    contributions: [[], [user("a")], [user("b")]],
    messages: [user("a"), user("b")],
  } as unknown as ContextView;
  assert.equal(cutPoint(view, 1_000_000), 10, "a context smaller than the kept part keeps everything");
});
