import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryExtension } from "../src/index.ts";

const declared = async (overrides: Record<string, unknown>) => {
  const sections = createMemoryExtension(overrides).sections ?? [];
  assert.equal(sections.length, 1);
  assert.equal((sections[0] as unknown as { key: string }).key, "journaled-context");
  const text = await (sections[0] as unknown as { render(): string }).render();
  return [...text.matchAll(/^tools\.([a-z_]+)\(/gm)].map((m) => m[1]);
};

test("the section lists the tools; with codemodeOnly only recall, since the maintenance tools are deferred", async () => {
  assert.deepEqual(await declared({}), ["jcm_compress", "jcm_remove", "jcm_cancel", "jcm_journal", "jcm_recall"]);
  assert.deepEqual(await declared({ codemodeOnly: true }), ["jcm_recall"]);
  assert.deepEqual(createMemoryExtension({ describeTools: false }).sections ?? [], []);
});
