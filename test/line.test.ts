import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { resolveConfig } from "../src/index.ts";
import { compactionPolicy, triggerPoint } from "../src/pi.ts";
import { ctx, forks, headerIds, lineAt, scriptedModel, setup, textOf, WINDOW, type ForkScript } from "./helpers.ts";

const journalOnly: ForkScript = (_messages, instruction) =>
  [...instruction.matchAll(/^- journal entry (\d+), rank \d+:/gm)].map((match) => ({ name: "jcm_journal", args: { id: Number(match[1]), text: `Span ${match[1]}: a lookup was run.` } }));

/** A fork that journals every span it is asked for, compresses the oldest raw result and removes the oldest user message. */
const diligentFork: ForkScript = (messages, instruction) => {
  const cut = Number(/id lower than (\d+)/.exec(instruction)?.[1]);
  const calls = journalOnly(messages, instruction);
  const before = messages.slice(0, -1);
  const raw = before.filter((message: Message) => message.role === "toolResult" && !textOf(message).includes('compressed="true"'));
  const result = headerIds(raw, "toolResult").find((id) => id < cut);
  if (result !== undefined) calls.push({ name: "jcm_compress", args: { items: [{ id: result, text: "lookup returned forty numbered facts; fact 1 is 0." }] } });
  const user = headerIds(before, "user").find((id) => id < cut);
  if (user !== undefined) calls.push({ name: "jcm_remove", args: { items: [{ id: user, reason: "the lookup it asked for is done" }] } });
  return calls;
};

test("below Pi Durable's line nothing is applied; above it everything pending is applied, and Pi Durable asks its hook once", async () => {
  // The test model counts about 1,900 tokens after two lookups and 2,300 after three.
  const t = await setup({ spanTokens: 600, compaction: lineAt(2100, 300), compressedTextTokens: 60 }, scriptedModel(diligentFork));
  try {
    await t.say("lookup alpha");
    await t.say("lookup beta");
    await t.settle();
    let ledger = await t.ledger();
    assert.equal(ledger.spans.length, 1);
    assert.ok(Object.values(ledger.journal).some((entry) => !entry.applied), "a journal entry is pending");
    assert.ok((await t.size()) < 2100, `the context is below the line (${await t.size()})`);
    assert.ok(!(await t.entries()).some((entry) => entry.kind === "jcm.compaction"), "below the line nothing is applied");
    assert.equal(t.firings.length, 0, "and Pi Durable has not started a compaction");

    // The third lookup takes the context over the line in the middle of its run, after the tool round.
    await t.say("lookup gamma");
    await t.settle();
    const entries = await t.entries();
    const applied = entries.filter((entry) => entry.kind === "jcm.compaction");
    assert.equal(applied.length, 1, "everything pending was applied in one entry of edits");
    const answer = entries.findLast((entry) => entry.kind === "pi.assistant")!;
    assert.ok(applied[0]!.id < answer.id, "in the middle of the run, before its answer");
    const context = await t.context();
    assert.ok(context.some((line) => line.startsWith(`user: <journal id="${ledger.spans[0]!.id}"`)));
    assert.ok(context.some((line) => line.includes("lookup returned forty numbered facts")));
    assert.ok(!context.some((line) => line === "user: lookup alpha"));

    // Pi Durable still counted the old size for the request after the edits, so it started one compaction there.
    assert.deepEqual(t.firings.map((firing) => [firing.conversationId, firing.reason]), [[t.root.id, "threshold"]], "its hook ran once, in this conversation");
    assert.ok(!entries.some((entry) => entry.kind === "pi.compaction"), "and its own summary was declined");

    // With the real size reported, the context is below the line again and Pi Durable stays quiet.
    assert.ok((await t.size()) < 2100, `the edits took the context below the line (${await t.size()})`);
    await t.say("thanks");
    await t.say("thanks again");
    assert.equal(t.firings.length, 1, "no further compaction is started below the line");
    ledger = await t.ledger();
    assert.equal((await t.entries()).filter((entry) => entry.kind === "jcm.compaction").length, 1, "what the second fork run decided waits for the line");
  } finally {
    await t.close();
  }
});

test("the compaction block is stored in the conversation unchanged, and a worker fork has Pi Durable's compaction off", async () => {
  const block = { enabled: true, reserveTokens: 16_000, keepRecentTokens: 300, backgroundTokens: 0, modelOverrides: { "other/model": { reserveTokens: 5, keepRecentTokens: 7 } } };
  const t = await setup({ spanTokens: 300, compaction: block }, scriptedModel(journalOnly));
  try {
    await t.say("hello");
    assert.deepEqual((await t.root.agent(ctx)).compaction, block, "after the first run, exactly as it is in the settings");
    await t.say("lookup alpha");
    await t.settle();
    assert.deepEqual((await t.root.agent(ctx)).compaction, block);
    const workers = await forks(t);
    assert.equal(workers.length, 1, "one fork run was made");
    const worker = (await t.harness.conversation(workers[0]!.id, ctx))!;
    assert.notEqual((await t.ledger(worker)).worker, undefined, "it is a worker fork");
    assert.deepEqual((await worker.agent(ctx)).compaction, { enabled: false }, "Pi Durable never starts a compaction in it");
    assert.equal(t.firings.length, 0);
  } finally {
    await t.close();
  }
});

test("without a compaction block nothing is written, and with automatic compaction off pending edits wait", async () => {
  const plain = await setup({ spanTokens: 300 }, scriptedModel(journalOnly));
  try {
    await plain.say("lookup alpha");
    await plain.settle();
    assert.equal((await plain.root.agent(ctx)).compaction, undefined, "the conversation keeps the settings of the harness");
  } finally {
    await plain.close();
  }
  // The line is at zero, so everything would be applied at once if automatic compaction were on.
  const off = await setup({ spanTokens: 300, compaction: { ...lineAt(0, 200), enabled: false } }, scriptedModel(journalOnly));
  try {
    for (const topic of ["alpha", "beta", "gamma"]) {
      await off.say(`lookup ${topic}`);
      await off.settle();
    }
    const ledger = await off.ledger();
    assert.ok(Object.values(ledger.journal).filter((entry) => !entry.applied).length >= 2, "journal entries are pending");
    assert.ok(!(await off.entries()).some((entry) => entry.kind === "jcm.compaction"), "none was applied");
    assert.equal(off.firings.length, 0, "and Pi Durable started no compaction");
  } finally {
    await off.close();
  }
});

test("in a long run spans close after tool rounds, and each fork is made at a finished round", async () => {
  const t = await setup({ spanTokens: 600, compaction: { keepRecentTokens: 300 } }, scriptedModel(journalOnly));
  try {
    await t.say("chain alpha beta gamma delta epsilon");
    await t.settle();
    const entries = await t.entries();
    const ledger = await t.ledger();
    const answer = entries.findLast((entry) => entry.kind === "pi.assistant")!;
    const inside = ledger.spans.filter((span) => span.id < answer.id);
    assert.ok(inside.length >= 2, `spans closed in the middle of the one run (${inside.length})`);
    assert.equal(Object.keys(ledger.journal).length, ledger.spans.length, "and every span got its journal entry");
    const byId = new Map(entries.map((entry) => [entry.id as number, entry]));
    const workers = await forks(t);
    assert.ok(workers.length >= 2);
    for (const worker of workers) {
      const at = byId.get(worker.parent!.at as number)!;
      assert.ok(at.kind === "jcm.span" || at.kind === "jcm.fold", `fork ${worker.id} was made at the marker a tick wrote, not at a tool call (${at.kind})`);
      // What the fork saw ends in results, never in a call that waits for one.
      const before = entries.filter((entry) => entry.id < at.id && (entry.kind === "pi.assistant" || entry.kind === "pi.tool-result")).at(-1)!;
      assert.equal(before.kind, "pi.tool-result");
    }
    assert.ok(!entries.some((entry) => entry.kind === "jcm.compaction"), "far below the line, nothing was applied");
  } finally {
    await t.close();
  }
});

test("Pi Durable's own compaction is declined for a conversation that uses the extension", async () => {
  const t = await setup({}, scriptedModel(() => []));
  try {
    await t.say("lookup alpha");
    await t.say("lookup beta");
    await t.root.configure({ compaction: { keepRecentTokens: 10 } }, ctx);
    const id = await t.root.compact(undefined, ctx);
    const settled = await t.harness.waitForTask(id, ctx);
    assert.deepEqual((settled.state as { outcome: unknown }).outcome, { status: "completed", result: {} });
    assert.ok(!(await t.entries()).some((entry) => entry.kind === "pi.compaction"));
    assert.equal(t.firings.length, 1, "an extension selected before this one was asked first");
  } finally {
    await t.close();
  }
});

test("the settings take Pi Durable's compaction block as it is and leave out what Pi Durable would refuse", () => {
  const block = { enabled: false, reserveTokens: 800_000, keepRecentTokens: 20_000, backgroundTokens: 0, modelOverrides: { "openai/gpt-6-sol": { reserveTokens: 72_000 } } };
  assert.deepEqual(resolveConfig({ compaction: block }).compaction, block);
  assert.deepEqual(
    resolveConfig({ compaction: { enabled: "yes", reserveTokens: -1, keepRecentTokens: 2.5, backgroundTokens: 0, modelOverrides: { a: { reserveTokens: 7, extra: 1 }, b: 3 } } }).compaction,
    { backgroundTokens: 0, modelOverrides: { a: { reserveTokens: 7 } } },
  );
  assert.equal(resolveConfig({ compaction: 5 }).compaction, undefined);
  assert.equal(resolveConfig({}).compaction, undefined);
  // The three settings this block replaced are no longer read.
  const old = resolveConfig({ compactionTokens: 40_000, protectedTokens: 1, reserveTokens: 2 } as never) as Record<string, unknown>;
  assert.deepEqual([old.compactionTokens, old.protectedTokens, old.reserveTokens, old.compaction], [undefined, undefined, undefined, undefined]);
});

test("the copy of Pi Durable's rules gives the settings and the line Pi Durable's documentation states", () => {
  // The example of Pi Durable's README: a harness with an override for a small model, and a conversation with its own.
  const harness = { reserveTokens: 16_384, keepRecentTokens: 20_000, backgroundTokens: 32_768, modelOverrides: { "local/small-32k": { reserveTokens: 4096, keepRecentTokens: 8000, backgroundTokens: 4096 } } };
  const research = { keepRecentTokens: 60_000, modelOverrides: { "local/small-32k": { keepRecentTokens: 12_000 } } };
  const small = { provider: "local", modelId: "small-32k" };
  const large = { provider: "local", modelId: "large" };
  assert.equal(compactionPolicy(harness, large, research).keepRecentTokens, 60_000);
  assert.equal(compactionPolicy(harness, small, research).keepRecentTokens, 12_000);
  assert.equal(compactionPolicy(harness, small, undefined).keepRecentTokens, 8000);
  assert.equal(compactionPolicy(harness, small, { enabled: false }).enabled, false, "off in the conversation also beats the model override of the harness");
  assert.deepEqual(compactionPolicy(undefined, large, undefined), { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000, backgroundTokens: 32_768 });
  // The blocking point is the window minus the reserve; the background point lies `backgroundTokens` below it.
  assert.equal(triggerPoint(compactionPolicy(harness, small, undefined), 32_000), 32_000 - 4096 - 4096);
  assert.equal(triggerPoint(compactionPolicy(undefined, large, lineAt(200_000, 20_000)), WINDOW), 200_000);
  assert.equal(triggerPoint(compactionPolicy(undefined, large, { enabled: false }), WINDOW), undefined);
  assert.equal(triggerPoint(compactionPolicy(undefined, large, undefined), undefined), undefined);
});
