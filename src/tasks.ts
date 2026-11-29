import { configure, defineTask, LiveDoc, type CompactionSettings, type ContextView, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { applyCompaction } from "./compaction.ts";
import type { MemoryConfig } from "./config.ts";
import { asConversationId, asEntryId, LedgerDoc, ownLedger, spansWithoutJournal, type Ledger } from "./ledger.ts";
import { recordRemovalResults } from "./history.ts";
import { compactionPolicy, estimateContext, settingsKey, triggerPoint } from "./pi.ts";
import { forkInstruction } from "./prompts.ts";
import { closeSpan, countActivity } from "./spans.ts";
import { cutPoint } from "./view.ts";

/** A fork run that has been active this long is taken for lost, and the next one may start. */
const RUN_STALE_MS = 30 * 60_000;

/** `at` is the entry the fork is made at. A task created by a version before it existed forks at the newest entry. */
type ForkRunInput = { at?: number };
type ForkRunState = { phase: "start" } | { phase: "drive"; fork: number; cut: number; at?: number };
type TimerState = { phase: "wait" } | { phase: "check"; armedFor: number } | { phase: "cold"; armedFor: number };
type TickState = { phase: "run" };

const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;

/** How long a provider keeps a prompt cache, in seconds, as pi-ai's model catalog says. */
type PromptCache = { readonly short?: number; readonly long?: number };

/** What a task's runtime gives to read Pi Durable's compaction settings as they apply to its conversation. */
type PolicySource = {
  readonly settings: { readonly compaction?: CompactionSettings; readonly stream?: { readonly cacheRetention?: string } };
  readonly models: { getModel(provider: string, modelId: string): { contextWindow: number; promptCache?: PromptCache } | undefined };
  agent(context: Context): Promise<{ readonly model?: { readonly provider: string; readonly modelId: string }; readonly compaction?: CompactionSettings }>;
};

/** The durable tasks of the memory system. They are created by the hooks and by each other. */
export function memoryTasks(config: MemoryConfig) {
  /**
   * Pi Durable's compaction settings as they apply to this conversation and its current model. `write` says that
   * the conversation does not hold the extension's `compaction` block yet; the block is then used here already, and
   * the caller stores it. `line` is the context size above which Pi Durable starts a compaction, which is where the
   * extension applies its edits; `undefined` when automatic compaction is off or the model's window is not known.
   */
  async function piSettings(
    runtime: PolicySource,
    context: Context,
  ): Promise<{ write: boolean; keepRecentTokens: number; line: number | undefined; cacheLifetimeMs: number }> {
    const agent = await runtime.agent(context);
    const block = config.compaction;
    const write = block !== undefined && settingsKey(agent.compaction) !== settingsKey(block);
    const policy = compactionPolicy(runtime.settings.compaction, agent.model ?? { provider: "", modelId: "" }, block ?? agent.compaction);
    const model = agent.model === undefined ? undefined : runtime.models.getModel(agent.model.provider, agent.model.modelId);
    return { write, keepRecentTokens: policy.keepRecentTokens, line: triggerPoint(policy, model?.contextWindow), cacheLifetimeMs: cacheLifetime(runtime, agent.model, model?.promptCache) };
  }

  /**
   * How long the provider keeps this conversation's prompt cache after a request: the setting for the exact model, then
   * the model catalog (the short or the long lifetime, as the harness's `cacheRetention`), then `cacheLifetimeMs`.
   */
  function cacheLifetime(runtime: PolicySource, ref: { provider: string; modelId: string } | undefined, cache: PromptCache | undefined): number {
    const own = ref === undefined ? undefined : config.cacheLifetimeByModel[`${ref.provider}/${ref.modelId}`];
    if (own !== undefined) return own;
    const seconds = runtime.settings.stream?.cacheRetention === "long" ? cache?.long : cache?.short;
    return typeof seconds === "number" && seconds > 0 ? seconds * 1000 : config.cacheLifetimeMs;
  }

  /**
   * One fork run: fork the conversation, give the fork its instruction, and wait for it. The fork writes its
   * decisions to this conversation's ledger through the memory tools; nothing here changes the context.
   */
  const ForkRun = defineTask<ForkRunInput, ForkRunState, null>({
    name: "jcm.fork-run",
    version: 1,
    initial: () => ({ phase: "start" }),
    phases: {
      start: async (task, runtime, context) => {
        const conversationId = runtime.conversationId;
        const at = task.input.at;
        // The fork point is a moment between two steps of the conversation, which may be in the middle of a run that
        // has gone on since. The cut is taken from the context as it was there, which is all the fork will see.
        const view = await runtime.context(conversationId, context, at === undefined ? undefined : { at: asEntryId(at) });
        const { keepRecentTokens } = await piSettings(runtime, context);
        const cut = cutPoint(view, keepRecentTokens);
        await runtime.commit(async (tx) => {
          // A rerun after a restart finds the fork it already made.
          const existing = (await tx.scanConversations({ ownerTaskId: task.id }, 1)).items[0];
          if (existing !== undefined) return { status: "running", checkpoint: { phase: "drive", fork: existing.id, cut, ...(at === undefined ? {} : { at }) } };
          const point = at === undefined ? await tx.latestEntryId(conversationId) : asEntryId(at);
          if (point === undefined) {
            await endRun(tx, conversationId, runtime.now());
            return completed;
          }
          const fork = await tx.forkConversation(conversationId, point, { ownership: { kind: "task", taskId: task.id } });
          // The fork received a copy of the ledger. Marking the copy makes it a worker: its memory tools then use
          // this conversation's ledger, and it runs no memory system of its own.
          (await tx.doc(LedgerDoc, fork.id)).worker = { parent: conversationId, cut };
          // Pi Durable's compaction is off in the fork: nothing is applied there, so its hook would only fire for
          // other extensions, on every request of a fork made near the line.
          await configure(tx, fork.id, { maxTurns: config.forkTurnLimit, compaction: { enabled: false } });
          return { status: "running", checkpoint: { phase: "drive", fork: fork.id, cut, ...(at === undefined ? {} : { at }) } };
        }, context);
      },
      drive: async (task, runtime, context) => {
        const conversationId = runtime.conversationId;
        const { fork, cut, at } = task.state.checkpoint;
        try {
          const ledger = (await runtime.snapshot(LedgerDoc, conversationId, context)) as Ledger | undefined;
          const handle = await runtime.conversation(asConversationId(fork), context);
          if (ledger !== undefined && handle !== undefined) {
            // A span that closed after the fork was made is not in the fork's context. It waits for the next run.
            const seen = at === undefined ? ledger : { ...ledger, spans: ledger.spans.filter((span) => span.id <= at) };
            const submission = await handle.submit(
              { type: "input", content: forkInstruction(seen, config, cut), requestId: `jcm.fork-run:${task.id}` },
              context,
            );
            await submission.wait(context);
          }
        } catch (error) {
          // A failed run changes nothing: what it wrote stays pending, and the spans it missed are picked up next time.
          runtime.report?.({ kind: "task_error", error });
        }
        await runtime.commit(async (tx) => {
          await endRun(tx, conversationId, runtime.now());
          return completed;
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const ledger = await tx.doc(LedgerDoc, runtime.conversationId);
        ledger.run.active = false;
        return aborted;
      }, context);
    },
  });

  /**
   * Mark the run as over and start the next one when a span closed in the meantime.
   *
   * A fork run's decisions are written in commits that add no entry to this conversation, and a fork receives the
   * ledger as it was at the commit of the entry it is made at. So a fork made right after a fork run does not get that
   * run's decisions. That is accepted: the fork's own fork runs decide them again.
   */
  async function endRun(tx: Tx, conversationId: ConversationId, now: number): Promise<void> {
    const ledger = await tx.doc(LedgerDoc, conversationId);
    const again = ledger.run.queued;
    ledger.run = { active: false, queued: false, startedAt: 0 };
    // The fork's requests read this conversation's context, so the provider keeps the cache from their end on.
    touch(ledger, now);
    if (again) await requestRun(tx, conversationId, ledger, now);
  }

  /** Record a use of the prompt cache at `at`, when it is later than the last one recorded. */
  function touch(ledger: Ledger, at: number): void {
    ledger.cache = { touchedAt: Math.max(ledger.cache?.touchedAt ?? 0, at) };
  }

  /**
   * Start a fork run when a span waits for its journal entry. Only one runs at a time per conversation. The fork is
   * made at the last boundary the ledger recorded, never at whatever the newest entry is by the time the task runs:
   * in the middle of a run that can be a tool call whose results do not exist yet.
   */
  async function requestRun(tx: Tx, conversationId: ConversationId, ledger: Ledger, now: number, size?: number): Promise<void> {
    if (spansWithoutJournal(ledger).length === 0) return;
    // Below `prepareFromTokens` nothing is prepared: most conversations never get near a line, and a later fork run
    // covers every span that still waits for its journal entry.
    if (size !== undefined && size < config.prepareFromTokens) return;
    if (ledger.run.active && now - ledger.run.startedAt < RUN_STALE_MS) {
      ledger.run.queued = true;
      return;
    }
    ledger.run = { active: true, queued: false, startedAt: now };
    const input: ForkRunInput = ledger.boundary === undefined ? {} : { at: ledger.boundary };
    await tx.createTask(ForkRun, input, { ownership: { kind: "conversation" }, conversationId, background: true });
  }

  /**
   * Everything that follows new activity, in one commit: count it, close the span when it is large enough (or when
   * `closeOpenSpan` asks for it), start a fork run, and apply what is pending when the context is above `line`.
   * Nothing is applied below the line: an edit makes the provider process the context again from that point and
   * drops the model's later thinking, so it waits until Pi Durable would compact.
   */
  async function afterActivity(
    tx: Tx,
    conversationId: ConversationId,
    ledger: Ledger,
    view: ContextView,
    options: { now: number; closeOpenSpan: boolean; line: number | undefined },
  ): Promise<void> {
    // The first time, start at the oldest entry of the context. For a conversation that existed before the extension
    // was selected, what an earlier compaction or reset left behind is not counted: the model no longer sees it.
    if (ledger.counted === 0 && view.entries.length > 0) {
      ledger.counted = view.entries.reduce((oldest, entry) => Math.min(oldest, entry.id), Number.POSITIVE_INFINITY) - 1;
    }
    // Removals recorded by an earlier version do not say which tool results leave with them, and the instruction of
    // a fork needs that. It is done here, before this commit writes any entry: the history cannot be read after that,
    // and the commit that makes the fork may not change this ledger.
    try {
      await recordRemovalResults(tx, conversationId, ledger);
    } catch {
      // Without them the instruction lists those removals by their id alone, as it did before.
    }
    await countActivity(tx, conversationId, ledger, options.now);
    // This commit runs between two steps of the conversation, so its newest entry is a place a fork can be made at.
    // It is read here: a commit cannot read entries any more once it has written one.
    let newest: number | undefined = await tx.latestEntryId(conversationId);
    if (ledger.open.tokens >= config.spanTokens || options.closeOpenSpan) {
      newest = (await closeSpan(tx, conversationId, ledger, options.closeOpenSpan ? "silence" : "size", config.foldSize))?.newest ?? newest;
    }
    if (newest !== undefined) ledger.boundary = newest;
    const size = estimateContext(view);
    await requestRun(tx, conversationId, ledger, options.now, size);

    if (options.line === undefined || size <= options.line) return;
    await applyCompaction(tx, conversationId, ledger, view);
  }

  /** When the newest request of the context started, as pi-ai stamps an assistant message; `undefined` without one. */
  function lastRequestAt(view: ContextView): number | undefined {
    const last = view.messages.findLast((message) => message.role === "assistant");
    return last === undefined ? undefined : last.timestamp;
  }

  /**
   * The silence timer of an idle conversation, in two steps. First, just before the provider's prompt cache would
   * expire (`prepareMarginMs` before it), it closes the open span and starts a fork run, which reads the context while
   * the cache is still warm. Then, with a soft line set, it waits until the cache has expired (`coldMarginMs` after the
   * last use, a fork run's included) and applies what is pending if the context is above the soft line: the next
   * request has to write the whole context anyway, so the edits cost no cache. Activity in between ends both steps.
   */
  const SilenceTimer = defineTask<Record<string, never>, TimerState, null>({
    name: "jcm.silence-timer",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (_task, runtime, context) => {
        const ledger = await runtime.snapshot(LedgerDoc, runtime.conversationId, context);
        const last = ledger?.timer.last ?? runtime.now();
        const { cacheLifetimeMs } = await piSettings(runtime, context);
        const prepareAt = last + Math.max(0, cacheLifetimeMs - config.prepareMarginMs);
        await runtime.sleepUntil(prepareAt, { phase: "check", armedFor: last }, context);
      },
      check: async (task, runtime, context) => {
        const conversationId = runtime.conversationId;
        const view = await runtime.context(conversationId, context);
        const pi = await piSettings(runtime, context);
        const armedFor = task.state.checkpoint.armedFor;
        await runtime.commit(async (tx) => {
          const ledger = await ownLedger(tx, conversationId);
          if (ledger === undefined) return completed;
          // Activity arrived while it slept: wait again from the new time.
          if (ledger.timer.last !== armedFor) return { status: "running", checkpoint: { phase: "wait" } };
          // A run in progress is not silence.
          if ((await tx.doc(LiveDoc, conversationId)).run !== undefined) {
            ledger.timer.last = runtime.now();
            return { status: "running", checkpoint: { phase: "wait" } };
          }
          if (pi.write) await configure(tx, conversationId, { compaction: config.compaction });
          await afterActivity(tx, conversationId, ledger, view, { now: runtime.now(), closeOpenSpan: true, line: pi.line });
          if (config.softLineTokens <= 0) {
            ledger.timer.armed = false;
            return completed;
          }
          const until = Math.max(ledger.cache?.touchedAt ?? 0, armedFor) + pi.cacheLifetimeMs + config.coldMarginMs;
          return { status: "sleeping", checkpoint: { phase: "cold", armedFor }, until };
        }, context);
      },
      cold: async (task, runtime, context) => {
        const conversationId = runtime.conversationId;
        const view = await runtime.context(conversationId, context);
        const pi = await piSettings(runtime, context);
        const armedFor = task.state.checkpoint.armedFor;
        await runtime.commit(async (tx) => {
          const ledger = await ownLedger(tx, conversationId);
          if (ledger === undefined) return completed;
          // Activity: the cache is in use again, so nothing is applied now. The timer starts over from that activity.
          if (ledger.timer.last !== armedFor) return { status: "running", checkpoint: { phase: "wait" } };
          if ((await tx.doc(LiveDoc, conversationId)).run !== undefined) {
            ledger.timer.last = runtime.now();
            return { status: "running", checkpoint: { phase: "wait" } };
          }
          const now = runtime.now();
          // A fork run still reads the context: its end is the cache's last use. Look again once it has ended.
          if (ledger.run.active && now - ledger.run.startedAt < RUN_STALE_MS) {
            return { status: "sleeping", checkpoint: { phase: "cold", armedFor }, until: now + config.coldMarginMs };
          }
          const coldAt = Math.max(ledger.cache?.touchedAt ?? 0, armedFor) + pi.cacheLifetimeMs + config.coldMarginMs;
          if (now < coldAt) return { status: "sleeping", checkpoint: { phase: "cold", armedFor }, until: coldAt };
          ledger.timer.armed = false;
          if (estimateContext(view) > config.softLineTokens) await applyCompaction(tx, conversationId, ledger, view);
          return completed;
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(async (tx) => {
        (await tx.doc(LedgerDoc, runtime.conversationId)).timer.armed = false;
        return aborted;
      }, context);
    },
  });

  /**
   * Runs after a tool round when there is something to do, and at the end of every run: it stores Pi Durable's
   * compaction settings in the conversation, closes spans, starts fork runs and applies what is pending above Pi
   * Durable's line. It also records when the newest request started, from which the silence timer counts.
   */
  const Tick = defineTask<Record<string, never>, TickState, null>({
    name: "jcm.tick",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (_task, runtime, context) => {
        const conversationId = runtime.conversationId;
        const view = await runtime.context(conversationId, context);
        const pi = await piSettings(runtime, context);
        await runtime.commit(async (tx) => {
          const ledger = await ownLedger(tx, conversationId);
          if (ledger === undefined) return completed;
          const now = runtime.now();
          if (pi.write) await configure(tx, conversationId, { compaction: config.compaction });
          await afterActivity(tx, conversationId, ledger, view, { now, closeOpenSpan: false, line: pi.line });
          const requested = lastRequestAt(view);
          ledger.timer.last = requested === undefined ? now : Math.min(requested, now);
          touch(ledger, ledger.timer.last);
          if (!ledger.timer.armed) {
            ledger.timer.armed = true;
            await tx.createTask(SilenceTimer, {}, { ownership: { kind: "conversation" }, conversationId, background: true });
          }
          return completed;
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => aborted, context);
    },
  });

  return { ForkRun, SilenceTimer, Tick };
}
