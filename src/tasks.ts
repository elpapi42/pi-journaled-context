import { configure, defineTask, LiveDoc, type CompactionSettings, type ContextView, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { applyCompaction } from "./compaction.ts";
import type { MemoryConfig } from "./config.ts";
import { asConversationId, asEntryId, hasPending, LedgerDoc, ownLedger, spansWithoutJournal, type Ledger } from "./ledger.ts";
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
type TimerState = { phase: "wait" } | { phase: "check"; armedFor: number };
type TickState = { phase: "run" };

const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;

/** What a task's runtime gives to read Pi Durable's compaction settings as they apply to its conversation. */
type PolicySource = {
  readonly settings: { readonly compaction?: CompactionSettings };
  readonly models: { getModel(provider: string, modelId: string): { contextWindow: number } | undefined };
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
  async function piSettings(runtime: PolicySource, context: Context): Promise<{ write: boolean; keepRecentTokens: number; line: number | undefined }> {
    const agent = await runtime.agent(context);
    const block = config.compaction;
    const write = block !== undefined && settingsKey(agent.compaction) !== settingsKey(block);
    const policy = compactionPolicy(runtime.settings.compaction, agent.model ?? { provider: "", modelId: "" }, block ?? agent.compaction);
    const window = agent.model === undefined ? undefined : runtime.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow;
    return { write, keepRecentTokens: policy.keepRecentTokens, line: triggerPoint(policy, window) };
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
            await endRun(tx, conversationId);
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
          await endRun(tx, conversationId);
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
  async function endRun(tx: Tx, conversationId: ConversationId): Promise<void> {
    const ledger = await tx.doc(LedgerDoc, conversationId);
    const again = ledger.run.queued;
    ledger.run = { active: false, queued: false, startedAt: 0 };
    if (again) await requestRun(tx, conversationId, ledger, Date.now());
  }

  /**
   * Start a fork run when a span waits for its journal entry. Only one runs at a time per conversation. The fork is
   * made at the last boundary the ledger recorded, never at whatever the newest entry is by the time the task runs:
   * in the middle of a run that can be a tool call whose results do not exist yet.
   */
  async function requestRun(tx: Tx, conversationId: ConversationId, ledger: Ledger, now: number): Promise<void> {
    if (spansWithoutJournal(ledger).length === 0) return;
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
    await requestRun(tx, conversationId, ledger, options.now);

    if (options.line === undefined || estimateContext(view) <= options.line) return;
    if (hasPending(ledger)) await applyCompaction(tx, conversationId, ledger, view);
  }

  /** The silence timer: when no activity arrives for `silenceMs`, the open span is closed. Activity restarts it. */
  const SilenceTimer = defineTask<Record<string, never>, TimerState, null>({
    name: "jcm.silence-timer",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (_task, runtime, context) => {
        const ledger = await runtime.snapshot(LedgerDoc, runtime.conversationId, context);
        const last = ledger?.timer.last ?? runtime.now();
        await runtime.sleepUntil(last + config.silenceMs, { phase: "check", armedFor: last }, context);
      },
      check: async (task, runtime, context) => {
        const conversationId = runtime.conversationId;
        const view = await runtime.context(conversationId, context);
        const pi = await piSettings(runtime, context);
        await runtime.commit(async (tx) => {
          const ledger = await ownLedger(tx, conversationId);
          if (ledger === undefined) return completed;
          // Activity arrived while it slept: wait again from the new time.
          if (ledger.timer.last !== task.state.checkpoint.armedFor) return { status: "running", checkpoint: { phase: "wait" } };
          // A run in progress is not silence.
          if ((await tx.doc(LiveDoc, conversationId)).run !== undefined) {
            ledger.timer.last = runtime.now();
            return { status: "running", checkpoint: { phase: "wait" } };
          }
          ledger.timer.armed = false;
          if (pi.write) await configure(tx, conversationId, { compaction: config.compaction });
          await afterActivity(tx, conversationId, ledger, view, { now: runtime.now(), closeOpenSpan: true, line: pi.line });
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
   * compaction settings in the conversation, closes spans, starts fork runs and applies what is pending.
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
          ledger.timer.last = now;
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
