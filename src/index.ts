import { defineExtension, section } from "@earendil-works/pi-durable";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveConfig, type MemoryConfig } from "./config.ts";
import { toolList } from "./tool-list.ts";
import { memoryHooks } from "./hooks.ts";
import { memoryTasks } from "./tasks.ts";
import { memoryTools } from "./tools/index.ts";

export { DEFAULT_CONFIG, resolveConfig, type MemoryConfig } from "./config.ts";
export { LedgerDoc, type Ledger } from "./ledger.ts";

/** The name conversations select the extension by. */
export const EXTENSION_NAME = "pi-journaled-context";

/**
 * The code-mode namespace of the tools: code mode's section lists it in one line, and `api("memory")` shows recall (the
 * maintenance tools are deferred, so only fork runs see them).
 */
export const NAMESPACE = {
  name: "memory",
  description: "Recall what compaction shortened: the original behind a compressed tool result or a <journal> entry, by its id.",
};

/**
 * Journaled Context Memory: short-term memory for Pi Durable. Fork runs decide in the background what to compress, what to remove and what to
 * write in the journal; a compaction of our own applies those decisions as context edits, without calling a model. It applies them where
 * Pi Durable's compaction settings make Pi Durable start a compaction, and declines the summary Pi Durable would write.
 *
 * The extension adds nothing to the system prompt: its tools are the `memory` namespace, which code mode's section lists,
 * and the agent learns about recall from the namespace and the tool's description, which `api("memory")` shows. Only a
 * fork run is told about the other tools, in its instruction. With `describeTools`, a `journaled-context` section lists
 * the tools too: recall alone, since the other tools are deferred.
 */
export function createMemoryExtension(overrides: Partial<MemoryConfig> = {}) {
  const config = resolveConfig(overrides);
  const tasks = memoryTasks(config);
  const tools = memoryTools(config);
  const list = config.describeTools ? toolList(tools) : undefined;
  return defineExtension({
    name: EXTENSION_NAME,
    namespace: NAMESPACE,
    tools,
    sections: list ? [section("journaled-context", () => list)] : [],
    tasks: [tasks.Tick, tasks.SilenceTimer, tasks.ForkRun],
    hooks: memoryHooks(tasks, config),
  });
}

/** As Headless Pi loads it: settings come from `<workspace>/.hpi/pi-journaled-context.json`, three folders above this one. */
export default createMemoryExtension(loadConfig(fileURLToPath(new URL(`../../../${EXTENSION_NAME}.json`, import.meta.url))));
