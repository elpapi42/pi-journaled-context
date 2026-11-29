import assert from "node:assert/strict";
import { test } from "node:test";
import { ctx, forks, lineAt, scriptedModel, setup, sleep, type ForkScript } from "./helpers.ts";

const journalOnly: ForkScript = (_messages, instruction) =>
  [...instruction.matchAll(/^- journal entry (\d+), rank \d+:/gm)].map((match) => ({ name: "jcm_journal", args: { id: Number(match[1]), text: `Span ${match[1]}: a lookup was run.` } }));

/** When the newest request of the root started, as pi-ai stamps the assistant message. */
async function lastRequest(t: Awaited<ReturnType<typeof setup>>): Promise<number> {
  const messages = (await t.root.context(ctx)).messages;
  return messages.findLast((message) => message.role === "assistant")!.timestamp;
}
const compactions = async (t: Awaited<ReturnType<typeof setup>>) => (await t.entries()).filter((entry) => entry.kind === "jcm.compaction");

/** Wait until `check` holds, for at most `ms`. */
async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(10);
  }
  return check();
}

test("an idle conversation's fork run starts just before the cache would expire, counted from the request's start", async () => {
  // A cache lifetime of 600 ms and a margin of 200 ms: the span closes 400 ms after the last request started.
  const t = await setup({ spanTokens: 100_000, compaction: { keepRecentTokens: 200 }, cacheLifetimeMs: 600, prepareMarginMs: 200 }, scriptedModel(journalOnly));
  try {
    await t.say("lookup alpha");
    const started = await lastRequest(t);
    assert.equal((await t.ledger()).timer.last, started, "the timer counts from when the newest request started");
    await sleep(Math.max(0, started + 250 - Date.now()));
    assert.equal((await t.ledger()).spans.length, 0, "250 ms after the request: still warm, nothing closed");
    assert.ok(await until(async () => (await t.ledger()).spans.length === 1, started + 590 - Date.now()), "closed before the cache would expire");
    assert.ok(Date.now() < started + 600 + 100, "and close to the planned moment");
    await t.settle();
    assert.equal((await forks(t)).length, 1, "its fork run ran");
    assert.equal((await compactions(t)).length, 0, "without a soft line, nothing is applied on silence");
  } finally {
    await t.close();
  }
});

test("above the soft line, the cold apply waits until the cache expired after the fork run's own use of it", async () => {
  const t = await setup({ spanTokens: 100_000, compaction: { keepRecentTokens: 200 }, softLineTokens: 100, cacheLifetimeMs: 600, prepareMarginMs: 200, coldMarginMs: 50 }, scriptedModel(journalOnly));
  try {
    await t.say("lookup alpha");
    // The fork run ends some time after the span closed, 400 ms after the request; its end is the cache's last use.
    assert.ok(await until(async () => {
      const ledger = await t.ledger();
      return ledger.spans.length === 1 && !ledger.run.active && Object.values(ledger.journal).length === 1;
    }, 3000), "the fork run wrote the journal entry");
    const touched = (await t.ledger()).cache!.touchedAt;
    assert.ok(touched > (await lastRequest(t)) + 300, "the fork run's end was recorded as the last use of the cache");
    await sleep(Math.max(0, touched + 400 - Date.now()));
    assert.equal((await compactions(t)).length, 0, "400 ms after the fork run: the cache is still warm, nothing applied");
    assert.ok(await until(async () => (await compactions(t)).length === 1, touched + 1500 - Date.now()), "applied once the cache expired");
    const applied = (await compactions(t))[0]!;
    assert.equal(applied.head !== undefined, true, "as a compaction with its head marker");
    assert.equal((await t.ledger()).timer.armed, false);
    assert.ok((await t.context()).some((line) => line.startsWith("user: <journal ")), "the journal entry is now shown");
  } finally {
    await t.close();
  }
});

test("when the conversation resumes before the cache expired, nothing is applied", async () => {
  const t = await setup({ spanTokens: 100_000, compaction: { keepRecentTokens: 200 }, softLineTokens: 100, cacheLifetimeMs: 600, prepareMarginMs: 200, coldMarginMs: 50 }, scriptedModel(journalOnly));
  try {
    await t.say("lookup alpha");
    assert.ok(await until(async () => {
      const ledger = await t.ledger();
      return ledger.spans.length === 1 && !ledger.run.active && Object.values(ledger.journal).length === 1;
    }, 3000));
    const touched = (await t.ledger()).cache!.touchedAt;
    await sleep(Math.max(0, touched + 200 - Date.now()));
    await t.say("thanks");
    const resumed = await lastRequest(t);
    await sleep(Math.max(0, touched + 700 - Date.now()));
    assert.equal((await compactions(t)).length, 0, "the old cold moment passed without an apply: the cache was in use again");
    assert.equal((await t.ledger()).timer.last, resumed, "the timer starts over from the new request");
  } finally {
    await t.close();
  }
});

test("with a soft line, the hard line still applies in the middle of a run", async () => {
  // The test model counts about 1,900 tokens after two lookups and 2,300 after three.
  const t = await setup({ spanTokens: 600, compaction: lineAt(2100, 300), softLineTokens: 1000, cacheLifetimeMs: 60_000 }, scriptedModel(journalOnly));
  try {
    await t.say("lookup alpha");
    await t.say("lookup beta");
    await t.settle();
    assert.equal((await compactions(t)).length, 0);
    await t.say("lookup gamma");
    await t.settle();
    const entries = await t.entries();
    const applied = entries.filter((entry) => entry.kind === "jcm.compaction");
    assert.equal(applied.length, 1, "applied at the hard line, not waiting for the cache to expire");
    assert.ok(applied[0]!.id < entries.findLast((entry) => entry.kind === "pi.assistant")!.id, "before the run's answer");
  } finally {
    await t.close();
  }
});

test("below prepareFromTokens no fork run starts, and a later one covers the spans that waited", async () => {
  const t = await setup({ spanTokens: 300, compaction: { keepRecentTokens: 200 }, prepareFromTokens: 1_700, cacheLifetimeMs: 60_000 }, scriptedModel(journalOnly));
  try {
    await t.say("lookup alpha");
    await t.settle();
    let ledger = await t.ledger();
    assert.ok(ledger.spans.length >= 1, "spans still close");
    assert.equal((await forks(t)).length, 0, "but no fork run starts while the context is small");
    assert.equal(Object.keys(ledger.journal).length, 0);
    await t.say("lookup beta");
    await t.settle();
    ledger = await t.ledger();
    assert.ok((await t.size()) >= 1_700, `the context passed the threshold (${await t.size()})`);
    assert.equal((await forks(t)).length, 1, "one fork run starts");
    assert.equal(Object.keys(ledger.journal).length, ledger.spans.length, "and it wrote a journal entry for every span, the earlier ones included");
  } finally {
    await t.close();
  }
});

test("a cache lifetime set for the exact model comes before the default", async () => {
  const probe = await setup({ spanTokens: 100_000 }, scriptedModel(journalOnly));
  const model = (await probe.root.agent(ctx)).model!;
  await probe.close();
  const key = `${model.provider}/${model.modelId}`;
  const t = await setup({ spanTokens: 100_000, compaction: { keepRecentTokens: 200 }, cacheLifetimeMs: 60_000, cacheLifetimeByModel: { [key]: 500 }, prepareMarginMs: 200 }, scriptedModel(journalOnly));
  try {
    await t.say("lookup alpha");
    const started = await lastRequest(t);
    assert.ok(await until(async () => (await t.ledger()).spans.length === 1, started + 1000 - Date.now()), "the span closed after 300 ms, not after 59.8 s");
  } finally {
    await t.close();
  }
});
