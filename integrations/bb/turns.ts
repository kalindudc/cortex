import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { CortexRunner } from "./cli";
import type { MemoryMode, MemoryTracker } from "./memory";
import type { createMemoryTelemetry } from "./memory-telemetry";
import { type LookupFacts, type RequestDecision, TASKS_PER_EVENT, threadAudience } from "./memory-telemetry-report";
import { pendingIdSchema, PENDING_MENTION_PROVIDER } from "./pending-context-contract";
import type { CortexRealtimeChannel, CortexState } from "./state";
import type { Workstreams } from "./workstreams";

// The cue, limits and shell patterns mirror src/extensions/pi.ts. The bb checkpoint uses its native tools.
export const TURN_LIMITS = {
  pages: 20,
  pageSize: 100,
  files: 10,
  candidates: 3,
  queryChars: 1000,
  minFiles: 3,
  firstHits: 5,
  laterHits: 3,
  reportChars: 1000,
  pendingReports: 10,
  foldCooldownMs: 30 * 60_000,
} as const;

/** Providers whose bb bridge injects a steer into the running turn; an ACP bridge's steer cancels the prompt. */
export const STEER_PROVIDERS: ReadonlySet<string> = new Set(["pi", "claude-code", "codex"]);

/**
 * A later request that asks for earlier work: continue/resume/pick up/left
 * off/remember/previous/earlier, "where/what was|were|did|is", or an `@<id>`
 * reference. Recency words and "again" are left out: boilerplate carries them
 * ("Last output" in a wake-up, "call loom_submit again"), and they started
 * most later lookups that no agent used.
 */
export const RECALL_CUE =
  /\b(continu(e|ing)|resum(e|ing)|pick(ed)? up|left off|remember|previous(ly)?|earlier)\b|\b(where|what)\s+(was|were|did|is)\b|(?<![\w@])@\d+\b/i;
/** How matching tasks tell the agent to load one. */
const LOAD_HINT = 'cortex_recall "@<id>"';
/**
 * A message a plugin sent rather than a person typed (bb records both with initiator "user"): it opens with a
 * bracketed tag word, then optional detail, such as `[loom]`, `[shuttle]`, `[Flare reminder]` or `[wake-up wk_\u2026 \u00b7
 * <reason>]`, whose reason can run to 200 characters. Never a person's `[WIP]` (one capitals word), a task box
 * `[ ]` or `[x]`, or a Markdown link `[the spec](\u2026)`.
 */
const PLUGIN_HEADER = /^\[(?![A-Z0-9]+\])[A-Za-z][A-Za-z0-9-]+(?:[ :\u00b7][^\]\n]{0,300})?\](?!\()/;
/** Commands that write to a stream the thread works on (`cortex add` ids come from its output); reads never count. */
const FOCUS_COMMAND = /\bcortex\s+(?:edit|update|mv)\s+(\d+)\b/g;
/** Shell writes recovered from the timeline; native memory writes call wrote() directly. */
const MEMORY_WRITE = /\bcortex\s+(?:edit|add|update)\b/;

export type EventRow = { seq: number; type: string; createdAt: number; data: unknown };
/** A request as bb recorded it, with separate lookup text only when our composer pill was removed. */
export type RequestStart = { seq: number; createdAt: number; text: string; lookupText?: string; initiator: string; first: boolean };
/** The thread that started this one: a minion's parent, or the owner of a workflow agent; null for a thread a person started. */
export function startedBy(thread: { parentThreadId: string | null; lifecycleOwnerThreadId?: string | null }) {
  return thread.parentThreadId ?? thread.lifecycleOwnerThreadId ?? null;
}
export type RequestFacts = {
  outcome: "completed" | "failed" | "interrupted" | null;
  edited: string[];
  focus: number[];
  wroteMemory: boolean;
};

const requestSchema = z.object({
  input: z.array(z.unknown()),
  initiator: z.string(),
  target: z.object({ kind: z.string() }),
});
const feedbackTarget = z.object({ target: z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread-start") }),
  z.object({ kind: z.literal("new-turn") }),
  z.object({ kind: z.literal("auto"), expectedTurnId: z.null() }),
]) });
// Re-activation on restore can expose a previous request instead of a new turn.
const FEEDBACK_REQUEST_MAX_AGE_MS = 60_000;
const textPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  visibility: z.string().optional(),
  mentions: z.unknown().optional(),
});
const pillMentionSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  resource: z.object({ kind: z.literal("plugin"), pluginId: z.string(), itemId: z.string(), label: z.string().min(1) }),
});
const itemSchema = z.object({
  item: z.discriminatedUnion("type", [
    z.object({ type: z.literal("fileChange"), status: z.string(), changes: z.array(z.object({ path: z.string() })) }),
    z.object({
      type: z.literal("commandExecution"),
      status: z.string(),
      command: z.string(),
      aggregatedOutput: z.string().nullish(),
    }),
  ]),
});
const turnSchema = z.object({ status: z.enum(["completed", "failed", "interrupted"]) });

/** Deliberately crude: "yes", "ok continue" and "do it" look nothing up; the CLI's own term filter is the real one. */
function contentWords(text: string): number {
  return (text.match(/[\p{L}\p{N}]{3,}/gu) ?? []).length;
}

function withoutPendingPill({ text, mentions }: z.infer<typeof textPartSchema>, pluginId: string): string {
  if (!Array.isArray(mentions)) return text;
  const prefix = `${PENDING_MENTION_PROVIDER}:`;
  for (const mention of mentions) {
    const parsed = pillMentionSchema.safeParse(mention);
    if (!parsed.success) continue;
    const { start, end, resource } = parsed.data;
    if (
      resource.pluginId !== pluginId ||
      !resource.itemId.startsWith(prefix) ||
      !pendingIdSchema.safeParse(resource.itemId.slice(prefix.length)).success ||
      end > text.length ||
      text.slice(start, end) !== `@${resource.label}`
    ) continue;
    return `${text.slice(0, start)} ${text.slice(end)}`.trim();
  }
  return text;
}

function queryWindow(text: string): string {
  // Leading dashes and whitespace carry no terms, and a dash-leading value would read as a flag.
  return text.replace(/^[\s-]+/, "").slice(0, TURN_LIMITS.queryChars);
}

/** The request a `client/turn/requested` row records; null for any other row or shape. */
export function readStart(row: EventRow, pluginId: string): RequestStart | null {
  if (row.type !== "client/turn/requested") return null;
  const parsed = requestSchema.safeParse(row.data);
  if (!parsed.success) return null;
  const visible: string[] = [];
  const withoutPills: string[] = [];
  let stripped = false;
  for (const part of parsed.data.input) {
    const input = textPartSchema.safeParse(part);
    if (!input.success || input.data.visibility === "agent-only") continue;
    const clean = withoutPendingPill(input.data, pluginId);
    visible.push(input.data.text);
    withoutPills.push(clean);
    stripped ||= clean !== input.data.text;
  }
  const text = queryWindow(visible.join("\n"));
  const lookupText = stripped ? queryWindow(withoutPills.join("\n")) : text;
  return {
    seq: row.seq,
    createdAt: row.createdAt,
    text,
    ...(lookupText !== text ? { lookupText } : {}),
    initiator: parsed.data.initiator,
    first: parsed.data.target.kind === "thread-start",
  };
}

/**
 * How many matching tasks a request brings: a first request, or one with a recall cue, with at least two content
 * words and no plugin header, in a thread that looks up and whose provider takes a steer mid-turn. Null brings none.
 */
export function hitLimit(s: { mode: MemoryMode; providerId: string; start: RequestStart }): number | null {
  return matchingDecision(s).limit;
}

function matchingDecision({ mode, providerId, start }: { mode: MemoryMode; providerId: string; start: RequestStart }):
  { reason: RequestDecision; limit: number | null } {
  if (mode === "off") return { reason: "off", limit: null };
  if (!STEER_PROVIDERS.has(providerId)) return { reason: "unsupported_provider", limit: null };
  if (start.initiator !== "user") return { reason: "not_user", limit: null };
  const noMatch = (text: string): RequestDecision | null => {
    if (PLUGIN_HEADER.test(text)) return "automated";
    if (contentWords(text) < 2) return "too_short";
    return start.first || RECALL_CUE.test(text) ? null : "no_cue";
  };
  // Removing a decoration may leave no ask, but it must not make a previously ineligible request eligible.
  const reason = noMatch(start.text) ?? (start.lookupText === undefined ? null : noMatch(start.lookupText));
  return reason === null
    ? { reason: "eligible", limit: mode === "write" && start.first ? TURN_LIMITS.firstHits : TURN_LIMITS.laterHits }
    : { reason, limit: null };
}

/** The stream ids a command touched: named ids, plus the new id a `cortex add` printed. */
function focusFromCommand(command: string, output: string): number[] {
  const ids = [...command.matchAll(FOCUS_COMMAND)].map(m => Number(m[1]));
  if (/\bcortex\s+add\b/.test(command)) {
    const added = /^\[(\d+)\]/m.exec(output) ?? /"id":(\d+)/.exec(output);
    if (added) ids.push(Number(added[1]));
  }
  return ids;
}

/** What a request did, from its `item/completed` and `turn/completed` rows; anything else is ignored. */
export function readRequest(rows: readonly EventRow[]): RequestFacts {
  const edited = new Set<string>();
  const focus: number[] = [];
  let wroteMemory = false;
  let outcome: RequestFacts["outcome"] = null;
  for (const row of rows) {
    if (row.type === "turn/completed") {
      const turn = turnSchema.safeParse(row.data);
      if (turn.success) outcome = turn.data.status;
      continue;
    }
    if (row.type !== "item/completed") continue;
    const parsed = itemSchema.safeParse(row.data);
    if (!parsed.success || parsed.data.item.status !== "completed") continue;
    const { item } = parsed.data;
    if (item.type === "fileChange") {
      for (const change of item.changes) edited.add(change.path);
    } else {
      focus.push(...focusFromCommand(item.command, item.aggregatedOutput ?? ""));
      if (MEMORY_WRITE.test(item.command)) wroteMemory = true;
    }
  }
  return { outcome, edited: [...edited], focus, wroteMemory };
}

/**
 * Whether a finished request earns ONE memory checkpoint turn: a writer's completed request that changed files and
 * wrote no memory, either with focus streams to re-sync ("update") or, with none, big enough to be worth a stream
 * ("attach"). Everything else is null.
 */
export function shouldCheckpoint(s: {
  mode: MemoryMode;
  outcome: RequestFacts["outcome"];
  wroteMemory: boolean;
  edited: number;
  focus: number;
}): "update" | "attach" | null {
  if (s.mode !== "write" || s.outcome !== "completed" || s.wroteMemory) return null;
  if (s.edited > 0 && s.focus > 0) return "update";
  if (s.focus === 0 && s.edited >= TURN_LIMITS.minFiles) return "attach";
  return null;
}

/** A member's final answer the starting thread received; `at` is when the member went idle. */
type Report = { threadId: string; chars: number; at: number };
const CHECKPOINT_TITLE = "Memory checkpoint (automatic, once per request)";
const CHECKPOINT_END = [
  "If a tool refuses the write, follow its advice and never use the shell to bypass it.",
  "Reply with one short line naming your choice.",
];

/** The checkpoint message: what changed, the streams to consider, and exactly one choice to make. */
export function checkpointPrompt(input:
  | { kind: "update" | "attach"; edited: string[]; focus: number[]; candidates: string }
  | { kind: "fold"; reports: Report[]; focus: number[] }
): string {
  if (input.kind === "fold") {
    return [
      CHECKPOINT_TITLE,
      "",
      "Fold member reports: you already have these reports in context.",
      ...input.reports.map(({ threadId, chars }) => `- @thread:${threadId} (${chars} characters)`),
      ...(input.focus.length > 0 ? ["", `Focus streams: ${input.focus.map(id => `@${id}`).join(", ")}`] : []),
      "",
      "Do EXACTLY ONE of:",
      "- UPDATE: fold durable findings into a matching stream listed in context or in your focus. Use cortex_note with task_id, a one-line summary and an exact search/replace anchor.",
      "- CREATE: call cortex_note with title, kind and Markdown body only for durable findings no stream covers. Create at most one. " +
        "Save verified findings with their sources and when they apply.",
      "- NOTHING: routine reports, status, or findings already saved.",
      "",
      ...CHECKPOINT_END,
    ].join("\n");
  }
  const files = input.edited.slice(0, TURN_LIMITS.files).map(path => `- ${path}`);
  const more = input.edited.length - TURN_LIMITS.files;
  if (more > 0) files.push(`- \u2026 and ${more} more`);
  const streams =
    input.kind === "update"
      ? `Focus streams (most recent first): ${input.focus.map(id => `@${id}`).join(", ")}`
      : `Candidate streams (one memory search):\n${input.candidates || "(none found)"}`;
  return [
    CHECKPOINT_TITLE,
    "",
    "This request changed files and wrote no cortex memory. Files changed:",
    ...files,
    "",
    streams,
    "",
    "Do EXACTLY ONE of:",
    "- UPDATE: use cortex_note with task_id and summary, and an exact search/replace anchor to re-sync State, Decisions, Next or the Verified line. Use cortex_update only for tasks in review or done.",
    "- ATTACH: ONE cortex_update on a listed stream naming this work.",
    "- CREATE: call cortex_note with title, kind and Markdown body only when no listed stream fits. Create at most one. " +
      "Keep one topic, add sources and when they apply, and exclude transient work.",
    "  Suggested headings: ## Goal, ## State, ## Decisions, ## Next, ## Files; add Verified: YYYY-MM-DD when relying on files.",
    "- NOTHING: no durable knowledge (a typo, formatting, throwaway work).",
    "",
    ...CHECKPOINT_END,
  ].join("\n");
}

export type MemoryTurns = {
  /** The thread already wrote memory, so its current request needs no save turn. */
  wrote(threadId: string): void;
};

/** One thread's request bookkeeping. */
type ThreadTurn = {
  /** The newest request's start, until an idle evaluates it or the checkpoint mark clears. */
  start: RequestStart | null;
  feedbackObservation?: object;
  /** When a native memory tool last wrote for the thread. */
  wroteAt: number;
  /** The plugin's save turn was sent and has not ended yet. */
  marked: boolean;
  /** An idle evaluation is running. */
  busy: boolean;
  /** Cortex was asked which streams the thread posted to; later writes reach the tracker directly. */
  consulted: boolean;
  idleReport?: { seq: number; starter: string; report: Report };
  reports?: Map<string, Report>;
  lastFoldAt?: number;
};

const contextSchema = z.object({
  hits: z.array(z.object({
    id: z.number().int().positive(),
    // Optional telemetry metadata must never reject a match from an older or newer CLI.
    synced: z.number().int().nonnegative().optional().catch(undefined),
    via: z.object({ kind: z.enum(["named", "parent", "thread", "ticket", "pr"]) }).optional().catch(undefined),
  })),
  hitsText: z.string(),
});
const streamsSchema = z.array(z.object({ id: z.number().int().positive() }));

type TurnThread = { id: string; parentThreadId: string | null; lifecycleOwnerThreadId?: string | null };

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Text the agent reads and the user's view of the thread leaves out. */
const agentOnly = (text: string) => [{ type: "text" as const, text, mentions: [], visibility: "agent-only" as const }];

/**
 * Around each request, as the pi extension does in plain pi: matching tasks steered into the running turn, and ONE
 * memory checkpoint turn after a request that changed files or received member reports and saved nothing.
 * Both read the request from bb's own events, which bb records in one shape for every provider.
 */
export function registerMemoryTurns(
  bb: BbPluginApi,
  deps: {
    runner: CortexRunner;
    state: CortexState;
    tracker: MemoryTracker;
    workstreams?: Workstreams;
    telemetry?: ReturnType<typeof createMemoryTelemetry>;
    restricted?: (thread: TurnThread) => boolean;
    checkpoints?: boolean;
    publish: (channel: CortexRealtimeChannel, payload: unknown) => void;
    modeOf(thread: TurnThread): Promise<MemoryMode>;
  },
): MemoryTurns {
  const { runner, state, tracker } = deps;
  const threads = new Map<string, ThreadTurn>();
  const turnOf = (threadId: string): ThreadTurn => {
    let entry = threads.get(threadId);
    if (!entry) {
      entry = { start: null, wroteAt: 0, marked: false, busy: false, consulted: false };
      threads.set(threadId, entry);
    }
    return entry;
  };
  const changed = (threadId: string): void => deps.publish("memory", { threadId });

  /** The save turn ended: clears the mark, the stored start and the saving state. */
  function settle(threadId: string, entry: ThreadTurn): void {
    entry.marked = false;
    entry.start = null;
    tracker.saved(threadId);
    changed(threadId);
  }

  /**
   * Looks up the tasks matching a request and steers them into its turn, unless the request is over by then. A
   * thread started by another gets only the tasks its request links to and the starting thread's own, never keyword
   * hits: its brief already carries the context. A connected section's brief goes first; ordinary hits still follow.
   */
  async function matchTasks(
    threadId: string, start: RequestStart, limit: number | null, parent: string | null, facts?: LookupFacts,
  ): Promise<void> {
    if (deps.workstreams && (deps.workstreams.store.hasBindings() || deps.workstreams.store.tracked(threadId))) {
      const context = await deps.workstreams.context(threadId);
      if (context.binding || context.bindingChanged) {
        if (context.status !== "ready") {
          tracker.failed(threadId, context.error ?? "Workstream changed; no context was substituted.");
          changed(threadId);
        } else {
          const current = () => threads.get(threadId)?.start?.seq === start.seq && !threads.get(threadId)?.marked;
          if (!current() || (await bb.sdk.threads.get({ threadId })).status !== "active" || !current()) {
            if (facts) facts.outcome = "brief_preempted";
            return;
          }
          // Configuration is preparation, not a delivery receipt; resend the full brief so this steer stands alone.
          await bb.sdk.threads.send({ threadId, mode: "steer", input: agentOnly(context.exactText) });
          deps.workstreams.record(context, "match", context.exactText);
        }
      }
    }
    if (limit === null) return;
    const { cwd } = await state.locate(threadId);
    // As in pi, a stream the memory summary lists can still match: the hit says it fits this request.
    const seen =
      tracker
        .get(threadId)
        ?.view.inContext.filter(entry => entry.via !== "summary")
        .map(entry => entry.id) ?? [];
    const query = start.lookupText ?? start.text;
    const args = [
      "memory",
      "context",
      "--json",
      "--no-primer",
      `--author=bb-${threadId}`,
      `--limit=${limit}`,
      `--load-hint=${LOAD_HINT}`,
      `--query=${query}`,
    ];
    if (parent !== null) args.push(`--parent=bb-${parent}`);
    if (seen.length > 0) args.push(`--exclude=${seen.join(",")}`);
    const started = Date.now();
    let out: z.infer<typeof contextSchema>;
    try {
      if (facts) facts.cliStarted = true;
      out = await runner.run(args, contextSchema, { cwd: cwd ?? undefined });
    } catch (err) {
      if (facts) facts.outcome = "lookup_error";
      tracker.failed(threadId, message(err));
      changed(threadId);
      return;
    }
    const ms = Date.now() - started;
    if (facts) {
      facts.hitCount = out.hits.length;
      facts.hits = out.hits.slice(0, TASKS_PER_EVENT).map(({ id, synced, via }) => ({ id, synced, link: via?.kind }));
      facts.outcome = out.hits.length === 0 ? "no_hits" : "no_offer_text";
    }
    if (!out.hitsText) return;
    // A lookup that outlived its request would steer into the save turn or the next request, and a steer on an
    // idle thread starts a turn, which would make the save turn's start fail.
    const current = (): boolean => {
      const entry = threads.get(threadId);
      return entry?.start?.seq === start.seq && !entry.marked;
    };
    if (facts) facts.outcome = "steer_error";
    if (!current() || (await bb.sdk.threads.get({ threadId })).status !== "active" || !current()) {
      if (facts) facts.outcome = "late";
      return;
    }
    try {
      const sent = await bb.sdk.threads.send({ threadId, mode: "steer", input: agentOnly(out.hitsText) });
      if (facts) facts.outcome = sent?.delivery === "sent" ? "steer_sent" : sent?.delivery === "queued" ? "steer_queued" : "steer_return_unknown";
    } catch (err) {
      bb.log.warn(`steering matching tasks into ${threadId} failed: ${message(err)}`);
      return;
    }
    tracker.matched(threadId, out.hits.map(hit => hit.id), query, out.hitsText.length, ms);
    changed(threadId);
  }

  /** The request's item and turn rows after its start, a bounded number of pages. */
  async function requestRows(threadId: string, afterSeq: number): Promise<EventRow[]> {
    const rows: EventRow[] = [];
    let after = afterSeq;
    for (let page = 0; page < TURN_LIMITS.pages; page++) {
      const batch = await bb.sdk.threads.events.list({
        threadId,
        afterSeq: String(after),
        order: "asc",
        limit: String(TURN_LIMITS.pageSize),
        types: ["item/completed", "turn/completed"],
      });
      rows.push(...batch);
      const last = batch.at(-1);
      if (last === undefined || batch.length < TURN_LIMITS.pageSize) break;
      after = last.seq;
    }
    return rows;
  }

  /**
   * The thread's focus streams, most recent first: the ones it wrote to in this process, or else, asked once per
   * process, the ones cortex records it posting to, which survive a restart of bb or the plugin. Null when cortex
   * could not say: a save turn then would invite a duplicate stream.
   */
  async function focusOf(threadId: string, entry: ThreadTurn): Promise<number[] | null> {
    const known = tracker.get(threadId)?.view.focus ?? [];
    if (known.length > 0 || entry.consulted) return known;
    let written: number[];
    try {
      const args = ["memory", "streams", `--author=bb-${threadId}`, `--limit=${TURN_LIMITS.candidates}`, "--json"];
      written = (await runner.run(args, streamsSchema)).map(row => row.id);
    } catch (err) {
      tracker.failed(threadId, message(err));
      changed(threadId);
      return null;
    }
    entry.consulted = true;
    if (written.length > 0) {
      // Oldest first, so the newest leads, as `focused` expects.
      tracker.focused(threadId, [...written].reverse());
      changed(threadId);
    }
    return written;
  }

  /** Decides whether the request that just ended earns the save turn, and starts it. */
  async function checkpoint(thread: TurnThread, entry: ThreadTurn, start: RequestStart): Promise<void> {
    const threadId = thread.id;
    if (deps.checkpoints === false) return;
    const idleReport = entry.idleReport?.seq === start.seq ? entry.idleReport : undefined;
    if (idleReport) delete entry.idleReport;
    const mode = await deps.modeOf(thread);
    const hasQueued = async () => (await bb.sdk.threads.queuedMessages.list({ threadId })).length > 0;
    const maySave = mode === "write" && !(await hasQueued());
    if (!maySave && !idleReport) return;
    const facts = readRequest(await requestRows(threadId, start.seq));
    if (idleReport && facts.outcome === "completed") {
      const starter = turnOf(idleReport.starter);
      const reports = (starter.reports ??= new Map());
      reports.delete(threadId);
      reports.set(threadId, idleReport.report);
      if (reports.size > TURN_LIMITS.pendingReports) reports.delete(reports.keys().next().value!);
    }
    if (!maySave) return;
    if (facts.focus.length > 0) {
      tracker.focused(threadId, facts.focus);
      changed(threadId);
    }
    const wroteMemory = facts.wroteMemory || entry.wroteAt >= start.createdAt;
    // A request that wrote memory handled the reports it could see, so a later fold would invite a duplicate.
    if (wroteMemory && facts.outcome === "completed" && entry.reports) {
      for (const [id, pending] of entry.reports) if (pending.at < start.createdAt) entry.reports.delete(id);
    }
    // Only a request that changed files and saved nothing can earn the turn, so only it reads focus from cortex.
    const focus =
      facts.edited.length > 0 && !wroteMemory && facts.outcome === "completed"
        ? await focusOf(threadId, entry)
        : (tracker.get(threadId)?.view.focus ?? []);
    if (focus === null) return;
    const kind = shouldCheckpoint({
      mode,
      outcome: facts.outcome,
      wroteMemory,
      edited: facts.edited.length,
      focus: focus.length,
    });
    const reports = kind === null && facts.outcome === "completed" && !wroteMemory &&
      (entry.lastFoldAt === undefined || Date.now() - entry.lastFoldAt >= TURN_LIMITS.foldCooldownMs)
      ? [...(entry.reports?.values() ?? [])] : [];
    if (kind === null && (reports.length === 0 || await hasQueued())) return;
    let candidates = "";
    const query = start.lookupText ?? start.text;
    if (kind === "attach" && contentWords(start.text) >= 2 && (query === start.text || contentWords(query) >= 2)) {
      try {
        const { cwd } = await state.locate(threadId);
        const args = [
          "memory",
          "context",
          "--json",
          "--no-primer",
          `--author=bb-${threadId}`,
          `--query=${query}`,
          `--limit=${TURN_LIMITS.candidates}`,
        ];
        const parent = startedBy(thread);
        if (parent !== null) args.push(`--parent=bb-${parent}`);
        candidates = (await runner.run(args, contextSchema, { cwd: cwd ?? undefined })).hitsText;
      } catch (err) {
        // No candidates: the checkpoint still offers CREATE and NOTHING.
        tracker.failed(threadId, message(err));
      }
    }
    // A newer request began while this one was evaluated: its own idle decides, and this save turn is stale.
    if (entry.start !== null) return;
    const prompt = checkpointPrompt(kind === null
      ? { kind: "fold", reports, focus }
      : { kind, edited: facts.edited, focus, candidates });
    tracker.checkpointing(threadId);
    changed(threadId);
    entry.marked = true;
    try {
      // "start" fails on a busy thread, so the save turn never interrupts the user or queues ahead of them.
      await bb.sdk.threads.send({ threadId, mode: "start", input: agentOnly(prompt) });
      if (kind === null) {
        entry.lastFoldAt = Date.now();
        for (const report of reports) {
          if (entry.reports?.get(report.threadId) === report) entry.reports.delete(report.threadId);
        }
      }
    } catch (err) {
      entry.marked = false;
      tracker.saved(threadId);
      changed(threadId);
      bb.log.warn(`starting the memory checkpoint in ${threadId} failed: ${message(err)}`);
    }
  }

  bb.events.on("thread.active", async ({ thread }) => {
    const feedbackObservation = deps.telemetry?.beginFeedbackRequest(thread.id);
    const notifiedAt = feedbackObservation ? Date.now() : 0;
    const previous = threads.get(thread.id);
    if (previous) delete previous.feedbackObservation;
    if (deps.restricted?.(thread)) return;
    const entry = turnOf(thread.id);
    if (entry.marked) return;
    if (feedbackObservation) entry.feedbackObservation = feedbackObservation;
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId: thread.id,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "1",
      });
      const row = rows[0];
      const start = row ? readStart(row, bb.pluginId) : null;
      if (entry.marked) return;
      const parent = startedBy(thread);
      const steerable = STEER_PROVIDERS.has(thread.providerId);
      const initiator = start?.initiator;
      const observed = row && deps.telemetry?.observe(thread.id, row.seq, {
        shape: start === null ? "unknown" : start.first ? "first" : "later",
        initiator: initiator === "user" || initiator === "agent" || initiator === "system" ? initiator : "unknown",
        child: parent !== null,
        steerable,
      }, threadAudience(thread.visibility, parent !== null));
      if (start === null) {
        observed?.decision("unknown", "unknown");
        return;
      }
      entry.start = start;
      try {
        const mode = await deps.modeOf(thread);
        const { reason, limit } = matchingDecision({ mode, providerId: thread.providerId, start });
        observed?.decision(mode, reason);
        if (feedbackObservation && threads.get(thread.id)?.feedbackObservation === feedbackObservation && !entry.marked &&
          reason === "eligible" && row && thread.status === "active" && thread.visibility === "visible" &&
          notifiedAt - row.createdAt >= 0 && notifiedAt - row.createdAt <= FEEDBACK_REQUEST_MAX_AGE_MS &&
          feedbackTarget.safeParse(row.data).success) {
          observed?.bindFeedback(feedbackObservation);
        }
        const firstBrief = start.first && start.initiator === "user" && mode !== "off" && steerable;
        if (limit !== null || firstBrief) {
          const record = limit === null ? undefined : observed?.lookup();
          const facts: LookupFacts | undefined = record && { outcome: "setup_error", cliStarted: false, hitCount: null, hits: [] };
          try {
            await matchTasks(thread.id, start, limit, parent, facts);
          } finally {
            if (facts) record?.(facts);
          }
        }
      } finally {
        observed?.decision("unknown", "unknown");
      }
    } catch (err) {
      bb.log.warn(`reading the request of ${thread.id} failed: ${message(err)}`);
    } finally {
      if (entry.feedbackObservation === feedbackObservation) delete entry.feedbackObservation;
    }
  });

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    deps.telemetry?.endRequest(thread.id);
    const entry = threads.get(thread.id);
    if (entry) delete entry.feedbackObservation;
    if (deps.restricted?.(thread) || !entry) return;
    try {
      if (entry.marked) {
        settle(thread.id, entry);
        return;
      }
      // bb can go idle again without a new request (an environment restore).
      const start = entry.start;
      if (start === null) return;
      const starter = thread.visibility === "visible" ? startedBy(thread) : null;
      const chars = lastAssistantText?.length ?? 0;
      if (deps.checkpoints !== false && starter !== null && chars >= TURN_LIMITS.reportChars) {
        entry.idleReport = { seq: start.seq, starter, report: { threadId: thread.id, chars, at: Date.now() } };
      }
      if (entry.busy) return;
      entry.start = null;
      entry.busy = true;
      try {
        let next: RequestStart | null = start;
        while (next !== null) {
          await checkpoint(thread, entry, next);
          // A request that began and ended during that evaluation had its own idle skipped: evaluate it now.
          next = null;
          if (entry.start !== null && !entry.marked) {
            const live = await bb.sdk.threads.get({ threadId: thread.id });
            if (live.status === "idle" && entry.start !== null && !entry.marked) {
              next = entry.start;
              entry.start = null;
            }
          }
        }
      } finally {
        entry.busy = false;
      }
    } catch (err) {
      bb.log.warn(`the memory checkpoint of ${thread.id} failed: ${message(err)}`);
    }
  });

  // A failed request earns no save turn, and a failed save turn ends like a finished one.
  bb.events.on("thread.failed", ({ thread }) => {
    deps.telemetry?.endRequest(thread.id);
    try {
      const entry = threads.get(thread.id);
      if (entry) delete entry.feedbackObservation;
      if (entry?.marked) settle(thread.id, entry);
      else if (entry) {
        entry.start = null;
        delete entry.idleReport;
      }
    } catch (err) {
      bb.log.warn(`ending the memory checkpoint of ${thread.id} failed: ${message(err)}`);
    }
  });

  const drop = ({ thread }: { thread: { id: string } }): void => {
    deps.telemetry?.endRequest(thread.id);
    threads.delete(thread.id);
  };
  bb.events.on("thread.archived", drop);
  bb.events.on("thread.deleted", drop);

  return {
    wrote(threadId) {
      turnOf(threadId).wroteAt = Date.now();
    },
  };
}
