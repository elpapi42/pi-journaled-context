import assert from "node:assert/strict";
import { test } from "node:test";
import { lineAt, headerIds, scriptedModel, setup, textOf, type ForkScript } from "./helpers.ts";

const SMALL = { spanTokens: 600, compaction: lineAt(1500, 300), compressedTextTokens: 60, recallPageTokens: 80, codemodeOnly: true };

/**
 * A fork that does its work in one codemode script: a request that is refused, then the journal entry and a
 * compression. The refusal must not end the script.
 */
const scriptingFork: ForkScript = (messages, instruction) => {
  const cut = Number(/id lower than (\d+)/.exec(instruction)?.[1]);
  const span = Number(/^- journal entry (\d+), rank 1:/m.exec(instruction)?.[1]);
  const before = messages.slice(0, -1);
  const user = headerIds(before, "user")[0]!;
  const result = headerIds(before, "toolResult").find((id) => id < cut)!;
  const code = [
    `const show = (name, value) => console.log(name + " " + JSON.stringify(value));`,
    `show("refused", await tools.jcm_compress({ items: [{ id: ${user}, text: "not a result" }] }));`,
    `show("journal", await tools.jcm_journal({ id: ${span}, text: "The user asked for lookups and I ran them [${result}]." }));`,
    `show("compressed", await tools.jcm_compress({ items: [{ id: ${result}, text: "lookup returned forty facts." }] }));`,
    `show("empty", await tools.jcm_remove({ items: [] }));`,
    `show("recall", await tools.jcm_recall({ id: ${result} }));`,
    `const page = await tools.jcm_recall({ id: ${span} });`,
    `show("page", page);`,
    `show("next", page.next === undefined ? null : await tools.jcm_recall({ id: ${span}, after: page.next }));`,
  ].join("\n");
  return [{ name: "codemode", args: { code } }];
};

test("with codemodeOnly, only recall is shown to the agent, and a fork does its work through codemode scripts", async () => {
  const t = await setup(SMALL, scriptedModel(scriptingFork), { codemode: true });
  try {
    await t.say("lookup alpha");
    await t.say("lookup beta");
    await t.settle();

    // What the main agent is told: the memory namespace in the codemode section (api("memory") shows recall), the
    // maintenance tools nowhere.
    const system = t.systems[0]!;
    assert.ok(system.includes("- memory: Recall what compaction shortened"), "the memory namespace is listed for codemode scripts");
    for (const name of ["jcm_compress", "jcm_remove", "jcm_cancel", "jcm_journal"]) {
      assert.ok(!system.includes(name), `${name} is not mentioned in the system prompt`);
    }
    assert.ok(!system.includes("## Memory"), "the extension adds no prompt section");

    // The fork was told about the tools in its instruction, and its script ran all three calls.
    const instruction = t.requests.flat().map(textOf).find((text) => text.includes("<memory-maintenance>"))!;
    assert.match(instruction, /Call them from a codemode script as `await tools\.<name>\(arguments\)`/);
    assert.match(instruction, /jcm_remove\(\{ items: \[\{ id: number, reason: string \}/);
    const output = t.requests.flat().map(textOf).find((text) => text.includes("Script completed"))!;
    const got = (name: string) => JSON.parse(new RegExp(`^${name} (.*)$`, "m").exec(output)![1]!);
    const refused = got("refused");
    assert.equal(refused.results.length, 1);
    assert.equal(refused.results[0].done, false, "the refusal came back as an object");
    assert.match(refused.results[0].note, /^Entry \d+ is a user message/);
    assert.equal(typeof refused.results[0].id, "number");
    const journal = got("journal");
    assert.equal(journal.recorded, true, "and the script went on");
    assert.match(journal.note, /^Recorded journal entry \d+ of rank 1/);
    assert.deepEqual(got("compressed").results.map((item: { done: boolean }) => item.done), [true]);
    assert.deepEqual(got("empty"), { results: [], error: "`items` is empty. Pass at least one item." });
    const recall = got("recall");
    assert.equal(recall.entries.length, 1);
    assert.match(recall.entries[0].text, /\[tool result: lookup\]/);
    const page = got("page");
    assert.ok(page.entries.length >= 1, "a span recalls its original entries");
    assert.equal(typeof page.next, "number", "a long span says where the next page starts");
    assert.equal(page.next, page.entries.at(-1).id);
    const following = got("next");
    assert.ok(following.entries.length >= 1 && following.entries[0].id > page.next, "and the next page continues after it");
    assert.match(instruction, /jcm_compress, jcm_remove and jcm_cancel return \{ results: \[\{ id, done, note \}\] \}/, "the fork is told what the tools return");
    const ledger = await t.ledger();
    assert.equal(Object.keys(ledger.journal).length, 1);
    assert.equal(Object.values(ledger.compressions).filter((item) => !item.applied).length, 1);
  } finally {
    await t.close();
  }
});
