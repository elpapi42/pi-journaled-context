import { parameters } from "./shared.ts";

/** The objects scripts get from the memory tools, as JSON Schemas. Codemode shows them as types, with these descriptions. */

const ERROR = (then: string) => ({ type: "string", description: `Why the call was refused; ${then}.` });

export const RECALL_OUTPUT = parameters(
  {
    entries: {
      type: "array",
      description: "What is behind the id: original entries, or the journal entries of the rank below. Each id can be recalled in turn.",
      items: parameters({ id: { type: "integer" }, text: { type: "string", description: "The entry with its header." } }),
    },
    next: { type: "integer", description: "The span continues: call again with `after` set to this for the next page." },
    error: ERROR("`entries` is then empty"),
  },
  ["next", "error"],
);

/** The answer of jcm_compress, jcm_remove and jcm_cancel: one object per item. */
export const BATCH_OUTPUT = parameters(
  {
    results: {
      type: "array",
      description: "One per item, in order.",
      items: parameters({
        id: { type: ["integer", "null"], description: "The id of the item; null when it was not a number." },
        done: { type: "boolean", description: "Whether the item was accepted." },
        note: { type: "string", description: "What was done, or why the item was refused." },
      }),
    },
    error: ERROR("no item was passed"),
  },
  ["error"],
);

export const JOURNAL_OUTPUT = parameters(
  {
    recorded: { type: "boolean" },
    note: { type: "string", description: "What was recorded, and which journal entry is due next, if any." },
    error: ERROR("nothing was recorded"),
  },
  ["note", "error"],
);
