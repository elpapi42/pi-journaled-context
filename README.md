# Journaled Context Memory

Journaled Context Memory (JCM) is short-term memory for [Pi Durable](https://github.com/earendil-works/pi). It lets a conversation go on without limit and without a visible compaction step.

This repository is the Pi Durable extension, `pi-journaled-context`. It is experimental.

## The idea

A long conversation cannot keep everything in the model's context. The usual answer is compaction: summarize the old part into one text. This extension does something else. It edits the context piece by piece and keeps a journal of what happened.

- **Tool results are compressed** into a short text when their full content is no longer needed.
- **User messages and assistant messages are never rewritten.** They stay word for word until they are no longer useful, and then they are removed. A message that stays useful can stay for the whole life of the conversation.
- **A journal records what happened.** Each stretch of activity gets one journal entry: a truthful account of what was asked, done, found and left open. Older journal entries fold into coarser ones, so the journal grows very slowly.
- **Nothing is lost.** The original entries stay in storage, and the agent can read them again with a recall tool.

The decisions are made in the background by a fork of the conversation, which has the whole context and reads it from the provider's cache. The agent's own context holds none of that work.

## Where it comes from

JCM combines three ideas, each from someone else's work:

- **Editing the context piece by piece,** from [Context Language Models](https://arxiv.org/abs/2609.37725) (Shao et al., 2026). There the working model edits its own context; here a background copy of the conversation does it.
- **A background process that records what happened,** from [Observational Memory](https://mastra.ai/research/observational-memory) (Mastra, 2026). Here the record is a journal that describes each stretch of activity, and nothing is written by guessing what will matter later.
- **Several levels of detail that always lead back to the originals,** from [LCM: Lossless Context Management](https://papers.voltropy.com/LCM) (Ehrlich and Blackman, Voltropy, 2026). Here these are the ranks of the journal and the recall tool.

## How it works

| Term | Meaning |
| --- | --- |
| Span | A fixed amount of new activity. A span closes after a tool round or at the end of a run once it is large enough, or when the conversation has been idle until just before the provider's prompt cache would expire. Closing it starts a fork run, unless the context is still smaller than `prepareFromTokens`. |
| Fork run | A forked copy of the conversation that decides what to compress and remove and writes the journal entry of the span. It changes nothing in the context; its decisions are stored as pending. |
| Rank | The level of a journal entry. A rank 1 journal entry covers one span. When a rank holds too many, its oldest fold into one journal entry of the next rank. The place and id of that coarser journal entry are reserved as soon as the entries it will cover exist, so every journal entry sits in time order with an id in order. |
| Compaction | Ours, replacing Pi Durable's. It applies everything pending as context edits, and drops the system prompt changes collected since the last one: when the context passes the size at which Pi Durable would compact (the hard line), or, above the soft line, once the prompt cache has expired while the conversation is idle. It calls no model, so it is immediate. |
| Recall | A tool that returns what is behind an id: the journal entries a higher rank was folded from, the original entries of a span, or the original of a compressed result. |

Between compactions the context only grows by the agent's own activity, so the provider's cache stays valid. A compaction makes the provider process the context again from the oldest thing it changed, and the provider drops the model's thinking after that point. So while the cache is warm nothing is applied before Pi Durable's line, also in the middle of a run; once it has expired, the next request writes the whole context anyway, and edits above the soft line cost nothing.

## What the model sees

User messages and tool results get a header with their id and time (UTC). Assistant messages are sent exactly as the model wrote them; the message that follows carries the assistant message's id as `after`.

```
user:         <entry id="23" at="2026-11-15 09:05"/>
              find out why the checkout test is flaky

assistant:    (tool call: bash …)

tool result:  <entry id="25" at="2026-11-15 09:09" after="24" compressed="true"/>
              3 of 20 runs failed, always "applies coupon once": expected total 90, got 80.

user:         <journal id="31" from="2026-11-15 09:05" to="2026-11-15 10:30" rank="1">
              The user asked why the checkout test is flaky. I ruled out pool exhaustion and found
              that two requests race on the same cart row in applyCoupon [25]. Left open: the fix.
              </journal>
```

A number in square brackets inside a journal entry is the id of an entry that mattered there. The agent can recall it directly.

## Install

### With Headless Pi

1. Put this folder in `<workspace>/.hpi/extensions/pi-journaled-context`.
2. Add `"pi-journaled-context"` to `defaultExtensions` in `<workspace>/.hpi/config.json`, or select it per conversation with `--add-extension pi-journaled-context`.
3. Restart the daemon.

Headless Pi imports the extension at the next start in any case; it does nothing in a conversation that does not select it.

Pi Durable's automatic compaction stays on in the conversations that select the extension: it is what says when to compact. The extension declines the summary Pi Durable would write and applies its own edits instead. See [When it compacts](#when-it-compacts).

### With Pi Durable directly

```ts
import { createMemoryExtension } from "./src/index.ts";

registry.install(createMemoryExtension({ spanTokens: 20_000, compaction: { reserveTokens: 72_000, backgroundTokens: 0 } }));
```

## Settings

With Headless Pi, settings are read from `<workspace>/.hpi/pi-journaled-context.json`. Every field is optional.

| Setting | Default | What it does |
| --- | --- | --- |
| `compaction` | none | Pi Durable's own compaction settings, see below |
| `spanTokens` | 20000 | New activity that closes a span and starts a fork run |
| `journalEntryTokens` | 300 | Ceiling of one journal entry |
| `compressedTextTokens` | 300 | Ceiling of one compressed tool result |
| `compressedTextRatio` | 0.5 | A compressed text may be at most this share of the original |
| `shortResultTokens` | 200 | A tool result below this size is not worth compressing; a fork run is told to leave it |
| `rankSize` | 30 | Most journal entries one rank may hold |
| `foldSize` | 10 | How many of a rank's oldest journal entries fold into one |
| `recallPageTokens` | 20000 | Most raw history one recall answer returns |
| `forkTurnLimit` | 16 | Turns a fork run may take |
| `softLineTokens` | 0 (off) | Above this size, what is pending is applied once the prompt cache has expired while the conversation is idle; see [The soft line](#the-soft-line) |
| `prepareFromTokens` | 0 | No fork run starts while the context is smaller than this; spans still close, and a later fork run covers them |
| `cacheLifetimeMs` | 300000 | How long the provider keeps the prompt cache after a request, when the model catalog does not say |
| `cacheLifetimeByModel` | `{}` | The same for an exact `provider/model`, in milliseconds; it comes before the catalog |
| `prepareMarginMs` | 30000 | An idle conversation's open span closes, and its fork run starts, this long before the cache would expire |
| `coldMarginMs` | 15000 | The soft line's apply waits this long after the cache would expire |
| `codemodeOnly` | false | Offer the memory tools only to codemode scripts, and keep the four maintenance tools out of codemode's tool list. Recommended; see below. |
| `describeTools` | false | Whether a prompt section (`journaled-context`) lists the tools: a line for each tool the model calls, then a `ts` block declaring each tool scripts call, for hosts whose code mode leaves each extension to list its own tools. Off where code mode lists the `memory` namespace and scripts use `api()`, as Pi Durable 1.9 does. |

Token counts are estimates, as pi-ai estimates them.

## When it compacts

The extension has no threshold of its own. Pi Durable's compaction settings say when to compact and how much recent context to leave alone, and they mean here what they mean in Pi Durable.

`compaction` is Pi Durable's `settings.compaction` block. The extension stores it in every conversation that selects it, unchanged, the first time it runs there and again when the block changes. It computes nothing from it. Without the block it stores nothing, and the settings of the harness apply.

| Setting | Pi Durable's meaning | What the extension does with it |
| --- | --- | --- |
| `enabled` | Automatic compaction on or off | Off: fork runs still prepare, but nothing is applied |
| `reserveTokens` | Above the model's window minus this, the next request waits for a compaction | That size is the line: above it, everything pending is applied |
| `keepRecentTokens` | Roughly how much recent context stays as it is | The recent part a fork run may not compress or remove |
| `backgroundTokens` | This far below the line, a compaction starts early; 0 disables it | When it is set, pending edits are applied from the earlier point. The edits call no model, so 0 is the usual choice |
| `modelOverrides` | The same fields for one exact `provider/model` | The line is counted down from each model's window, so models with different windows need their own `reserveTokens` |

```json
{
  "compaction": {
    "reserveTokens": 800000,
    "keepRecentTokens": 20000,
    "backgroundTokens": 0,
    "modelOverrides": { "openai/gpt-6-sol": { "reserveTokens": 72000 } }
  }
}
```

This puts the line at 200,000 tokens for a model with a window of 1,000,000 and for `openai/gpt-6-sol`, whose window is 272,000. A model whose window is smaller than the `reserveTokens` that applies to it has its line below zero: Pi Durable then starts a compaction before every request, and the extension applies at every tick. Give such a model an override.

What happens at the line:

1. After a tool round and at the end of a run, the extension counts the context as Pi Durable does. Above the line it applies what is pending, in one entry that is also a head marker (see below).
2. Before the next request, Pi Durable writes one complete system prompt after the marker. It still counts the size the provider reported for the last request, or estimates the context after a marker, so it starts a compaction. Its `beforeCompact` hook is asked, and this extension declines.
3. The request goes out with the edited context. The provider reports the new size, and Pi Durable stays quiet until the line is passed again.

### The soft line

The hard line applies edits while the provider's prompt cache is warm, so each time the provider writes the context again from the oldest edit. The soft line uses the moments when that write happens anyway: after the cache has expired.

An idle conversation goes through two steps, both counted from the start of its newest request, which is when it last used the cache:

1. **Prepare while the cache is warm.** `prepareMarginMs` before the cache would expire, the open span closes and its fork run starts. The fork reads the context from the cache, which keeps the cache alive until the fork's own last request.
2. **Apply once it is cold.** When the cache has expired after its last use, the fork run's included, and `coldMarginMs` more have passed, the extension applies what is pending if the context is still above `softLineTokens`. The next request writes the whole context in any case.

Activity in between ends both steps: the cache is in use again, nothing is applied, and the timer starts over from the new request. The cache lifetime is the model catalog's (`promptCache`, short or long as the harness's `cacheRetention`), an entry of `cacheLifetimeByModel`, or `cacheLifetimeMs`. Anthropic's is 300 s, so the fork starts 4 min 30 s after the newest request. For a provider whose catalog entry has no lifetime, such as OpenAI's, the default is a guess; OpenAI charges no extra for writing the cache, so a wrong guess costs little.

The soft line only applies what a fork run prepared, so `prepareFromTokens` should stay below it.

### System prompt changes

Pi Durable renders the system prompt before every request. When it changed since the last request, because a prompt file, an extension's section or a tool list changed, Pi Durable does not rewrite the start of the conversation: it appends the change as a `pi.system` entry where the conversation is. Models that take system messages in the middle of a conversation get each change there, in full: the changed sections, or every section again when a new section is inserted between others. Pi Durable drops these at its own compaction, whose head marker makes it write one complete prompt before the next request and leave out every earlier `pi.system` entry.

This extension does the same at each of its compactions. Its compaction entry is also a head marker, and the marker's `head` is where the context already starts: the start of the conversation, or the head of an earlier marker or reset. Nothing leaves the context and every edit still applies, but before the next request Pi Durable writes one current prompt and tool set, which leads the request, and leaves out the earlier ones.

- When nothing changed, the new prompt is the same as the one it replaces, and the request starts with the same bytes, so the provider's cache is kept.
- When something changed, the provider processes the context again from the start, once, and the earlier changes are gone.
- Above the line with nothing pending, a marker alone is written when earlier prompt changes are still in the context, and none while the prompt is clean.
- Until the provider reports a size after the marker, Pi Durable and the extension estimate the context from the messages, as Pi Durable does after its own compaction.

A worker fork has Pi Durable's compaction turned off, so none of this happens in a fork run.

### Other extensions on the compaction hook

An extension that wants to know about compactions hooks Pi Durable's `beforeCompact` and returns nothing. Pi Durable asks the extensions in the order the conversation selects them and stops at the first one that decides, so such an extension must be selected before this one.

- The hook is asked once for each compaction of ours, on the request right after the edits. It is given the entries before Pi Durable's own cut as they are after the edits; the raw history is still there through the hook's `entries()`.
- It can be asked more often. When a large user message takes the context over the line, it is asked on each request until the next tick has applied the edits, and once more after that. When the context is above the line and nothing is pending, it is asked on every request.

## Tools

| Tool | What it does | What a script gets |
| --- | --- | --- |
| `jcm_recall` | Returns what is behind an id. This is the one tool the agent uses in normal work. | `{ entries: [{ id, text }], next? }` |
| `jcm_compress` | Marks tool results to be replaced by a short text | `{ results: [{ id, done, note }] }` |
| `jcm_remove` | Marks user or assistant messages to leave the context; an assistant message takes its tool calls and their results with it | `{ results: [{ id, done, note }] }` |
| `jcm_cancel` | Withdraws a pending compression or removal | `{ results: [{ id, done, note }] }` |
| `jcm_journal` | Writes the text of one journal entry, of any rank | `{ recorded, note? }` |

The first is for the agent. The other four are the maintenance tools, meant for fork runs. Each one checks what it is asked and refuses with an explanation, for example when a target is inside the protected recent part or when a tool result would be removed alone.

Every tool declares its object as structured output, so a codemode script works with fields; a model that calls a tool directly reads text. A batch tool reports each item: `done` says whether it was accepted, `note` what was done or why it was refused. `jcm_recall` returns a span a page at a time, and `next` is the `after` of the next page. A call refused as a whole keeps its object, with `error` saying why, so the script goes on.

A fork run can call nothing but these tools. Every other tool call is blocked there, so a fork cannot act on the world.

### Who knows about the tools

The extension adds nothing to the system prompt by default: its tools are the code-mode namespace `memory` ("Recall what compaction shortened: the original behind a compressed tool result or a <journal> entry, by its id."), which code mode's section lists in one line, and `api("memory")` shows recall. With `describeTools` it adds a `journaled-context` section listing its tools: with `codemodeOnly`, only `jcm_recall`, since the maintenance tools are deferred. The agent learns about recall from that tool's description, and a fork run is told about the maintenance tools in its instruction.

- **With `codemodeOnly: true`** (needs the codemode extension): no memory tool is offered to the model directly. The four maintenance tools are deferred, so codemode does not list them and the agent does not know they exist. Only `jcm_recall` appears in codemode's tool list. A fork run calls the tools from codemode scripts.
- **With `codemodeOnly: false`:** all five are ordinary tools the model can call. Expect the agent to call the maintenance tools itself from time to time; in tests one model did so on every turn.

## Limits of this version

- **A compaction can come in the middle of a run.** A run that passes the hard line is edited at its next tool round; the soft line only applies between runs. The model then loses its own thinking from the edited point on, and the provider processes the context again from there.
- **Above the line the only measures are to apply what is pending and to drop earlier system prompt changes.** When there is nothing of either, the context stays above it, and Pi Durable starts and ends a compaction before every request. If the context reaches the model's window, the provider rejects the request, the extension declines the compaction Pi Durable starts for that, and the run fails with the provider's error.
- **The line does not move.** It is a size, not an amount of new activity. As the journal and the kept messages grow, the context after a compaction comes closer to the line and compactions come closer together.
- **Pi Durable's rules are copied.** `src/pi.ts` holds copies of how Pi Durable 1.6.0 picks (unchanged through 1.8.0) the compaction settings of a conversation and counts its context, because Pi Durable exports only their types. If a later version changes them, the extension applies at another size than the one where Pi Durable compacts.
- **A manual `compact()` does nothing** in a conversation that selects the extension: it is declined like any other.
- **Forks do not always read the parent's cache on OpenAI.** A fork gets a new provider session identity, and in tests most forks paid full price for their first request there. On Anthropic every fork read the cache.
- **Two hooks read what Pi Durable's documented hook interface does not list:** the header hook maps messages to entries with `context()`, and the hook after a tool round reads the compaction settings of the harness from `settings`. Without the first it falls back to the documented entry reads, without the second to Pi Durable's default settings.
- **The whole history stays in Pi Durable's active range,** because the head marker always points at the start of the context. Very long conversations will need more work here.
- **The fork of each fork run stays in storage** as a conversation owned by the task that made it.
- **A reset starts from nothing, also for the memory.** After `reset()` the journal entries from before it are not shown, which is what a reset means. The ledger is not cleared, though, so old journal entries still count toward their rank.
- Needs Pi Durable 1.8.0 or later (since 1.6.1 a `beforeCompact` decision is tagged, `{ kind: "decline" }`). On 1.8.0 the tests pass and it runs in Headless Pi. The models it was tried with, on 1.5.2: `gpt-6-sol`, `gpt-6-luna`, Claude Haiku 5.5, Sonnet 5.5, Opus 5.5 and Fable 5.2.

## Development

```sh
npm install
npm test          # tests with a fake provider
npm run typecheck
```

The code is TypeScript that Node runs directly, with no build step.

| File | What it holds |
| --- | --- |
| `src/index.ts` | The extension and its default export |
| `src/config.ts` | Settings and defaults |
| `src/ledger.ts` | The ledger document: spans, journal entries and pending decisions |
| `src/render.ts` | Headers and journal entries as the model sees them |
| `src/hooks.ts` | The hooks into Pi Durable's generation, compaction and tool tasks |
| `src/tasks.ts` | The tick after a tool round and at the end of a run, the silence timer (prepare before the cache expires, apply above the soft line once it has) and the fork run |
| `src/pi.ts` | Copies of Pi Durable's compaction rules: the settings of a conversation, the size of its context, the line |
| `src/spans.ts` | Counting activity and closing spans |
| `src/compaction.ts` | Turning pending decisions into context edits |
| `src/prompts.ts` | The prompt section, the fork's instruction and the tool descriptions |
| `src/tools/` | The memory tools |
| `src/view.ts`, `src/history.ts`, `src/tokens.ts` | Helpers for reading the context, the raw history and sizes |
