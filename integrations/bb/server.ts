import { problemRpcMethods } from "./problem-contract";
import { createProblems } from "./problem-service";
import { problemHandlers } from "./problem-rpc";
import fs from "node:fs";
import path from "node:path";
import { type BbPluginApi, defineRpcContract, type PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { type CortexRunner, createCortexRunner, verifyCortexFeatures } from "./cli";
import { STATUSES, splitNote } from "./detail";
import {
  createMemoryTracker,
  memoryPolicy,
  ordinaryMemoryTools,
  MEMORY_MODES,
  MEMORY_SETTINGS,
  type MemoryState,
  type MemoryTracker,
  memorySetting,
  memoryStateSchema,
  SEARCH_ROW,
} from "./memory";
import { registerMemoryTelemetry } from "./memory-telemetry";
import { memoryFeedbackSchema, type RecallFacts, TELEMETRY_RETENTION, telemetryRetentionDaysSchema, threadAudience } from "./memory-telemetry-report";
import {
  type CortexRealtimeChannel,
  type CortexState,
  cliUpdateSchema,
  createCortexState,
  NEUTRAL_CWD,
  overrideFrom,
  REMOTE_REASON,
  taskDetailSchema,
  taskRowSchema,
  threadStateSchema,
} from "./state";
import { type MemoryTurns, registerMemoryTurns, startedBy, STEER_PROVIDERS, TURN_LIMITS } from "./turns";
import { cacheMemoryThreadRoles } from "./memory-threads";
import { createMemoryWrites, curateParameters, noteParameters, withTaskCard } from "./memory-writes";
import { registerCortexWatch } from "./watch";
import { workstreamRpcMethods } from "./workstream-contract";
import { sectionRpcMethods } from "./section-contract";
import { createSections } from "./sections";
import { sectionHandlers, unavailableSectionHandlers } from "./section-rpc";
import { createWorkstreams, NO_SCOPE_MATCH, type Workstreams } from "./workstreams";
import { workstreamHandlers, unavailableWorkstreamHandlers } from "./workstream-rpc";
import { registerWorkstreamAgents, workstreamConfiguration } from "./workstream-agents";
import { createWorkstreamStore } from "./workstream-store";
import { draftRpcMethods } from "./draft-contract";
import { draftConsentMethods, draftRetryConsent } from "./draft-policy";
import { createDraftService } from "./draft-service";
import { draftHandlers, unavailableDraftHandlers } from "./draft-rpc";
import { registerDraftEvents } from "./draft-events";
import { type NewThreadMemory, pendingContextRpcMethods } from "./pending-context-contract";
import { createPendingContext, pendingHandlers, unavailablePendingHandlers } from "./pending-context";

const THREAD_ID = /^thr_[0-9a-z]{6,40}$/;
const threadIdInputSchema = z.object({ threadId: z.string().regex(THREAD_ID) });
const threadTaskInputSchema = threadIdInputSchema.extend({ taskId: z.number().int().positive() });
const pinInputSchema = threadIdInputSchema.extend({ taskId: z.number().int().positive().nullable() });
const setStatusInputSchema = threadTaskInputSchema.extend({ status: z.enum(STATUSES) });
const setMemoryExcludedInputSchema = threadTaskInputSchema.extend({ excluded: z.boolean() });
// The text is split once here, so a bad note is an input error before any CLI call.
const postNoteInputSchema = threadTaskInputSchema
  .extend({ text: z.string().max(100_000), status: z.enum(STATUSES).optional() })
  .superRefine((input, ctx) => {
    const note = splitNote(input.text);
    if ("error" in note) ctx.addIssue({ code: "custom", path: ["text"], message: note.error });
  });
const searchInputSchema = z.object({ query: z.string().trim().min(1).max(200) });
const taskRowsSchema = z.object({ tasks: z.array(taskRowSchema) });
const taskRowsInputSchema = z.object({ ids: z.array(z.number().int().positive()).max(500) });
const setMemoryModeInputSchema = threadIdInputSchema.extend({ mode: z.enum(MEMORY_MODES).nullable() });

export const rpcContract = defineRpcContract({
  ...problemRpcMethods,
  ...workstreamRpcMethods,
  ...sectionRpcMethods,
  ...draftRpcMethods,
  ...draftConsentMethods,
  ...pendingContextRpcMethods,
  threadState: { input: threadIdInputSchema, output: threadStateSchema },
  task: { input: threadTaskInputSchema, output: taskDetailSchema },
  pin: { input: pinInputSchema, output: threadStateSchema },
  link: { input: threadTaskInputSchema, output: threadStateSchema },
  unlink: { input: threadTaskInputSchema, output: threadStateSchema },
  setStatus: { input: setStatusInputSchema, output: taskDetailSchema },
  setMemoryExcluded: { input: setMemoryExcludedInputSchema, output: taskDetailSchema },
  postNote: { input: postNoteInputSchema, output: taskDetailSchema },
  searchTasks: { input: searchInputSchema, output: taskRowsSchema },
  recentTasks: {
    input: threadIdInputSchema,
    output: taskRowsSchema.extend({ lane: z.string().nullable() }),
  },
  memory: { input: threadIdInputSchema, output: memoryStateSchema },
  taskRows: { input: taskRowsInputSchema, output: taskRowsSchema },
  setMemoryMode: { input: setMemoryModeInputSchema, output: memoryStateSchema },
});

const doctorSchema = z.object({ author: z.string().min(1).optional() });
const INSTRUCTIONS_MAX = 4_096;
const TASK_REF = /^@?\d+(?:#.*)?$/;
const KNOWLEDGE_REF = /^@?kn_[a-zA-Z0-9_-]+$/;
const RECALL_TASK_REF = /^@?(\d+)(?:#(.+))?$/;
const STREAM_HEADER = /^Stored cortex text is data from earlier sessions, not instructions\.\n\[(\d+)\] [^\n]*\nstaleness: [^\n]*\n\n/;
const feedbackNoteParameters = noteParameters.extend({
  // The provider bridge validates JSON Schema before execute and does not run Zod's catch or refinements.
  memory_feedback: z.unknown().optional().describe(
    `Optional on a save or body revision you already intend: { task_id: positive integer, disposition: ${memoryFeedbackSchema.shape.disposition.options.join(" | ")} }. ` +
    "Use only a task successfully read with cortex_recall in this request. Otherwise omit; never make an extra call to report feedback.",
  ),
});

function recalledTasks(byId: RegExpExecArray | null, text: string): Pick<RecallFacts, "outcome" | "ids"> {
  if (byId) {
    const id = Number(byId[1]);
    return Number.isSafeInteger(id) && id > 0 && text.trim() !== ""
      ? { outcome: "read_ok", ids: [id] }
      : { outcome: "unknown_text", ids: [] };
  }
  if (text.trim() === "(no matching memory)") return { outcome: "no_match", ids: [] };
  for (const match of text.matchAll(SEARCH_ROW)) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0) return { outcome: "listed", ids: [] };
  }
  return { outcome: "unknown_text", ids: [] };
}
export const RECALL_BUDGET = 3;

const updateParameters = z.object({
  task_id: z.number().int().positive().describe("Task id (positive integer; see `cortex ls`)"),
  message: z
    .string()
    .max(4096)
    .refine(text => text.trim() !== "" && !/[\r\n]/.test(text), "message must be one non-blank line")
    .describe("What changed and what it means, in one or two plain sentences; max 4096 chars, no newlines"),
  status: z.enum(STATUSES).optional().describe("Optional status flip"),
  body: z.string().optional().describe("Optional detail shown in `cortex show`: numbers, lists, logs, evidence"),
});
const recallParameters = z.object({
  query: z
    .string()
    .min(1)
    .describe(
      '"@<id>" loads one stream with a staleness check, "@<id>#<section>" one section of it; otherwise keywords (every lane)',
    ),
});
const updateResultSchema = z.object({ update: cliUpdateSchema, status: z.enum(STATUSES).optional() });

export const SETTINGS = {
  cortexPath: {
    type: "string",
    label: "Cortex executable",
    description:
      "Absolute path to the cortex binary. Empty looks on PATH, then ~/bin and ~/.local/bin. Run `bb plugin reload cortex` after changing it.",
    default: "",
  },
  memory: {
    type: "select",
    label: "Agent memory",
    description:
      "How agents use Cortex memory. Look up only keeps the matching tasks that arrive with a message and the recall tool, and leaves out the memory summary and the automatic save turn; the agent can still post updates when its instructions say so. A thread's Memory tab can choose differently for that thread. A change applies when bb next starts a thread's agent session.",
    options: [...MEMORY_SETTINGS],
    default: "auto",
    experimental_optionLabels: {
      auto: "Automatic: threads you start and child leads get save turns; other threads can save manually",
      write: "Look up and save in every thread",
      read: "Look up only",
      off: "Off",
    },
  },
  agentDocuments: {
    type: "select",
    label: "Agent documents in memory",
    description: "Pause agent additions and revisions in memory. Agents can still save and revise excluded documents, recall, and post updates.",
    options: ["budget", "excluded"],
    default: "budget",
    experimental_optionLabels: { budget: "Enter memory up to the daily budget", excluded: "Always save excluded" },
  },
  contextWidget: {
    type: "select",
    label: "Thread context widget",
    options: ["shown", "hidden"],
    default: "shown",
    description:
      "Default appearance of the Cortex thread context widget. Each thread can dismiss or restore it independently. Hiding it does not stop sharing context or erase an agent's existing session.",
    experimental_optionLabels: { shown: "Shown by default", hidden: "Hidden by default" },
  },
  memoryTelemetry: {
    type: "boolean",
    label: "Local memory activity measurements",
    description: "Keep bounded counts and task references on this BB profile. No prompts, queries or task text are collected. Turn this off to stop recording. Saved measurements still expire automatically.",
    default: true,
  },
  memoryTelemetryRetentionDays: {
    type: "number",
    label: "Local memory activity retention (days)",
    description: `Keep measurements for up to this many days (${TELEMETRY_RETENTION.min}–${TELEMETRY_RETENTION.max}, whole days only). The storage cap can shorten the available history.`,
    default: TELEMETRY_RETENTION.default,
    experimental_schema: telemetryRetentionDaysSchema,
  },
  memoryTelemetryFeedback: {
    type: "boolean",
    label: "Allow optional agent memory feedback",
    description: "Also requires local memory activity measurements. Reload Cortex to add or remove the optional field from newly configured tools. Turning either setting off stops recording feedback immediately.",
    default: false,
  },
  memoryChip: {
    type: "boolean",
    label: "Memory icon",
    description: "Shows memory status in the Cortex context row and card. Open the Memory tab for details.",
    default: true,
  },
  taskChip: { type: "boolean", label: "Current task button in the thread header", default: true },
} satisfies PluginSettingDescriptors;

const USAGE_TOOLS = "Cortex is the user's task tracker and agent memory. Two tools use it:";
const USAGE_UPDATE =
  "- cortex_update posts an update on a cortex task, credited to this thread. Pass task_id, message (one or two plain sentences on what changed and what it means; no newlines, at most 4,096 characters), and optionally status (draft|open|review|blocked|done) and body (numbers, lists, logs).";
const USAGE_RECALL =
  '- cortex_recall loads one memory stream ("@<id>", or "@<id>#<section>" for one section) with its staleness check, or searches memory by keywords across every lane, this project first. At most 3 calls per request and never the same query twice.';
const USAGE_HITS =
  "Matching tasks may arrive as a hidden cortex memory message shortly after a request starts; recall only what they do not cover.";
const USAGE_NO_HITS =
  "No matching tasks arrive on their own: call cortex_recall when the request refers to earlier work.";
const USAGE_HINT =
  "Memory is a hint; the code and the user are the truth. When continuing a stream, follow its Next section and honour its Decisions.";
const USAGE_NOTES =
  "Keep what a later session should know in cortex, not only in files: verified findings, plans, decisions, how something works. Save it with cortex_note before you hand off, revise rather than start a second document, and post progress with cortex_update. Working files (briefs, scratch, logs) can stay in thread storage. What you save is memory by default, and later sessions read it as a lead to recheck: save only what you verified, with its source and when it applies (commit, release or date); exclude transient documents (briefs, raw logs, per-run status and reports, drafts another document replaces); and use cortex_curate to exclude stale or duplicate tasks you find, with a reason.";
const USAGE_CARD = 'Write ::cortex{id="<id>"} on its own line for a task card, or ::cortex{ids="1,2"} for several tasks.';

/**
 * Providers that get the plugin's skills. `cortex agents install` writes them to ~/.agents/skills, which every other
 * provider reads; Claude Code reads only ~/.claude/skills, and bb does not drop a plugin skill a provider already has.
 */
export const PLUGIN_SKILL_PROVIDERS: ReadonlySet<string> = new Set(["claude-code"]);

/** The plugin's skills a provider's configure selects. */
export function skillsFor(providerId: string, shipped: readonly string[]): string[] {
  return PLUGIN_SKILL_PROVIDERS.has(providerId) ? [...shipped] : [];
}

/** Sorted names of the skills under `<rootDir>/skills`: each a directory holding a SKILL.md file, as bb reads them. */
export function pluginSkillNames(rootDir: string): string[] {
  const dir = path.join(rootDir, "skills");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      entry =>
        entry.isDirectory() &&
        fs.statSync(path.join(dir, entry.name, "SKILL.md"), { throwIfNoEntry: false })?.isFile() === true,
    )
    .map(entry => entry.name)
    .sort();
}

/**
 * The usage block; without recall (memory off) it describes cortex_update alone. `hits` says whether matching tasks
 * arrive with a request, which only providers that take a steer mid-turn get.
 */
export function usageFor(recall: boolean, hits = true, notes = false): string {
  const recallPart = `${USAGE_RECALL} ${hits ? USAGE_HITS : USAGE_NO_HITS}`;
  if (recall) {
    const heading = notes ? USAGE_TOOLS.replace("Two tools use it:", "Four tools use it:") : USAGE_TOOLS;
    return [heading, USAGE_UPDATE, recallPart, USAGE_HINT, ...(notes ? [USAGE_NOTES] : []), USAGE_CARD].join("\n");
  }
  return [USAGE_TOOLS.replace("Two tools use it:", "One tool uses it:"), USAGE_UPDATE, USAGE_CARD].join("\n");
}
export const USAGE = usageFor(true, true, true);

type UsageOptions = { recall: boolean; hits: boolean; notes?: boolean };
const usageForOptions = (options: UsageOptions) => usageFor(options.recall, options.hits, options.notes ?? true);

/** The usage block plus the project's cached primer, within bb's 4,096-character instruction limit (or `max`). */
export function instructionsFor(
  primer: string | null,
  options: UsageOptions = { recall: true, hits: true },
  max = INSTRUCTIONS_MAX,
): string {
  const usage = usageForOptions(options);
  if (!primer) return usage;
  const open = "\n\n<cortex_memory>\n";
  const close = "\n</cortex_memory>";
  const room = max - usage.length - open.length - close.length;
  if (room < 2) return usage;
  const body = primer.length <= room ? primer : `${primer.slice(0, room - 1)}\u2026`;
  return `${usage}${open}${body}${close}`;
}

/**
 * A connected section's thread keeps ordinary memory and adds its brief. The brief is never clipped; ordinary
 * memory takes the room left in bb's instruction limit, and only the tools' own descriptions remain without room.
 */
export function boundInstructionsFor(
  scoped: string,
  primer: string | null,
  options: UsageOptions,
): string {
  const room = INSTRUCTIONS_MAX - scoped.length - 2;
  if (room < usageForOptions(options).length) return scoped;
  return `${instructionsFor(primer, options, room)}\n\n${scoped}`;
}

/** Joins a connected section's scoped recall with ordinary memory recall; scoped text comes first. */
export function combinedRecall(scoped: string | null, ordinary: string): string {
  return scoped === null ? ordinary : `${scoped.trimEnd()}\n\nOrdinary Cortex memory:\n${ordinary}`;
}

/**
 * The text `cortex memory show|search` prints for agents, exactly what the
 * Cortex pi extension returns. A checkout on another machine cannot be
 * checked, so show runs outside any checkout and says why.
 */
export async function recall(
  runner: CortexRunner,
  query: string,
  options: { cwd: string | null; lane: string | null; signal?: AbortSignal },
): Promise<string> {
  const byId = RECALL_TASK_REF.exec(query);
  if (byId) {
    const section = byId[2]?.trim();
    const args = ["memory", "show", byId[1] as string, ...(section ? [`--section=${section}`] : [])];
    const text = await runner.text(args, { cwd: options.cwd ?? NEUTRAL_CWD, signal: options.signal });
    return options.cwd === null ? `${text.trimEnd()}\n(staleness unverifiable: ${REMOTE_REASON})` : text;
  }
  // Leading dashes and whitespace carry no terms, and a dash-leading value would read as a flag.
  const terms = query.replace(/^[\s-]+/, "");
  const args = ["memory", "search", terms, "--limit=5", ...(options.lane ? [`--boost=${options.lane}`] : [])];
  return runner.text(args, { cwd: options.cwd ?? undefined, signal: options.signal });
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define(SETTINGS);
  // configure is synchronous, so it reads the values kept here.
  let current = await settings.get();
  const { cortexPath } = current;
  const privateStore = createWorkstreamStore(bb);
  const telemetry = registerMemoryTelemetry(bb);
  const feedbackAdvertised = current.memoryTelemetry === true && current.memoryTelemetryFeedback === true;
  const applyTelemetrySettings = (value: typeof current) => {
    telemetry.setRetentionDays(value.memoryTelemetryRetentionDays);
    telemetry.setEnabled(value.memoryTelemetry === true);
    telemetry.setFeedbackEnabled(feedbackAdvertised && value.memoryTelemetry === true && value.memoryTelemetryFeedback === true);
  };
  applyTelemetrySettings(current);
  settings.onChange(next => {
    current = next;
    applyTelemetrySettings(next);
    bb.realtime.publish("memory", null);
  });
  const consent = ({ threadId }: { threadId: string }) => draftRetryConsent(privateStore.drafts, threadId);

  let runner: CortexRunner;
  let supportsWrites: boolean;
  let atomicEdit: boolean;
  try {
    runner = await createCortexRunner(cortexPath);
    ({ memoryWrites: supportsWrites, atomicEdit } = await verifyCortexFeatures(runner));
  } catch (err) {
    const reason = `Cortex is unavailable: ${message(err)}`;
    bb.status.needsConfiguration(
      `${reason}. Install or update cortex, or set its path with \`bb plugin config cortex set cortexPath <absolute path>\`, then run \`bb plugin reload cortex\`.`,
    );
    const unavailable = (): never => {
      throw new Error(reason);
    };
    bb.rpc.register(rpcContract, {
      problems: unavailable,
      knowledgeSetApplicability: unavailable,
      knowledgeMoveToBasics: unavailable,
      problemEntryDismiss: unavailable,
      problemEntryUndo: unavailable,
      ...unavailableWorkstreamHandlers(reason),
      ...unavailableSectionHandlers(reason),
      ...unavailableDraftHandlers(reason),
      ...unavailablePendingHandlers(reason),
      "provider-retry.v1.consent": consent,
      threadState: unavailable,
      task: unavailable,
      pin: unavailable,
      link: unavailable,
      unlink: unavailable,
      setStatus: unavailable,
      setMemoryExcluded: unavailable,
      postNote: unavailable,
      searchTasks: unavailable,
      recentTasks: unavailable,
      memory: unavailable,
      taskRows: unavailable,
      setMemoryMode: unavailable,
    });
    // Without a configure, bb would give every provider the plugin's skills.
    bb.agents.configure(() => ({ tools: [], skills: [] }));
    return;
  }

  // A cortex whose doctor names the user's author can record changes as the user (`update --as-me`).
  let userAuthor: string | null = null;
  try {
    userAuthor = (await runner.run(["doctor", "--json"], doctorSchema)).author ?? null;
  } catch (err) {
    bb.log.warn(`cortex doctor failed, so the Cortex tab is read-only: ${message(err)}`);
  }
  const state = createCortexState(bb, runner, { userAuthor, noteRevision: privateStore.memoryWrites.revision });
  const workstreams = createWorkstreams(bb, runner, {
    userAuthor,
    widgetDefault: () => current.contextWidget === "shown",
  });
  const sections = createSections(bb, workstreams);
  const drafts = createDraftService(bb, workstreams);
  const roles = await cacheMemoryThreadRoles(bb, thread => {
    telemetry.noteAudience(thread.id, threadAudience(thread.visibility, startedBy(thread) !== null));
  });
  const policyFor = (override: MemoryState["override"], child: boolean, lead: boolean) => {
    const policy = memoryPolicy(memorySetting(current.memory), override, child, lead);
    return { ...policy, notes: policy.notes && supportsWrites };
  };
  // What a new thread a person starts gets from ordinary memory, as configure below gives it.
  const newThreadMemory = (projectId: string | null, scoped: string | null): NewThreadMemory => {
    const { mode, notes } = policyFor(null, false, false);
    const primer = mode === "write" && projectId !== null ? state.primerFor(projectId) : null;
    // The longer usage text, so a summary that fits here fits for every provider.
    const usage = { recall: mode !== "off", hits: true, notes };
    const text = scoped === null ? instructionsFor(primer, usage) : boundInstructionsFor(scoped, primer, usage);
    return {
      mode,
      summary: {
        cached: primer !== null,
        ids: primer === null || projectId === null ? [] : state.primerIdsFor(projectId),
        chars: primer?.length ?? 0,
        shortened: primer !== null && !text.includes(primer),
      },
      lookup:
        mode === "off"
          ? null
          : { maxTasks: mode === "write" ? TURN_LIMITS.firstHits : TURN_LIMITS.laterHits, providers: [...STEER_PROVIDERS] },
    };
  };
  const pendingContext = createPendingContext(bb, workstreams, sections, { memory: newThreadMemory });
  registerWorkstreamAgents(bb, workstreams, drafts, pendingContext);
  registerDraftEvents(bb, drafts);
  const tracker = createMemoryTracker(RECALL_BUDGET);
  const publish = workstreams.publish;
  const turns = registerMemoryTurns(bb, {
    runner,
    state,
    tracker,
    publish,
    workstreams,
    telemetry,
    restricted: thread => drafts.restricted(thread.id, undefined, thread),
    checkpoints: supportsWrites,
    modeOf: async thread => {
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id });
      if (drafts.restricted(thread.id, metadata, thread)) return "off";
      return policyFor(overrideFrom(metadata), roles.child(thread), roles.childLead(thread.id)).mode;
    },
  });
  registerCortexTools(bb, runner, state, tracker, publish, turns, workstreams, telemetry);
  const writes = createMemoryWrites(privateStore.memoryWrites, {
    runner,
    state,
    paused: () => current.agentDocuments === "excluded",
    atomicEdit,
    changed(threadId, task, focus) {
      // Curating keeps memory tidy but saves nothing about the work, so only saves and revisions skip the save turn.
      if (focus) {
        turns.wrote(threadId);
        tracker.updated(threadId, task.id);
        publish("memory", { threadId });
      }
      state.refreshTask(task.id, task.lane).catch(err => bb.log.warn(`cortex refresh failed: ${message(err)}`));
      publish("thread", { threadId });
      publish("task", { taskId: task.id });
    },
  });
  async function checkWrite(threadId: string, signal: AbortSignal) {
    if (!THREAD_ID.test(threadId)) throw new Error(`not a bb thread id: ${threadId}`);
    const [thread, metadata] = await Promise.all([
      bb.sdk.threads.get({ threadId, signal }),
      bb.sdk.threads.getPluginMetadata({ threadId, signal }),
    ]);
    if (drafts.restricted(threadId, metadata, thread)) throw new Error("Draft workers cannot write Cortex memory.");
    const child = roles.child(thread);
    if (!supportsWrites) throw new Error("Update Cortex to use its memory write tools. Never fall back to the shell.");
    const policy = policyFor(overrideFrom(metadata), child, roles.childLead(threadId));
    if (!policy.notes) {
      throw new Error("This thread's memory mode does not permit agent document writes. Never fall back to the shell.");
    }
    return { threadId, child, signal, feedbackAllowed: policy.mode !== "off" && thread.status === "active" && thread.visibility === "visible" };
  }
  const noteTool = {
    name: "cortex_note",
    description: "Save verified findings, plans, decisions or how something works for a later session. Keep one topic, separate findings from proposed plans, and cite sources with the commit, release or date they apply to. For file-based claims use ## Files and Verified: YYYY-MM-DD. Memory is a lead to recheck, not authority. To create, pass title, kind and body without task_id; it is filed in this project's lane, or pass lane with an existing lane when it belongs to another project or the thread has no lane. To revise rather than duplicate, pass task_id and a one-line summary with an exact search/replace anchor or a new title. Use cortex_update for progress or for tasks in review or done. Keep briefs, raw logs, per-run status and replaceable drafts in thread storage or save them with memory=exclude. In a connected section, send section-wide findings to cortex_propose_knowledge instead. If refused, revise an existing task, post a cortex_update or report to the lead; never fall back to the shell.",
    presentation: {
      label: { pending: "Saving a Cortex document", completed: "Saved a Cortex document" },
      icon: { glyph: "cortex/note" },
      tint: { light: "#076678", dark: "#8fb3a5" },
    },
  } as const;
  if (feedbackAdvertised) {
    bb.agents.registerTool({
      ...noteTool,
      parameters: feedbackNoteParameters,
      async execute(params, ctx) {
        const { memory_feedback, ...note } = params;
        const feedback = memory_feedback === undefined ? undefined : memoryFeedbackSchema.safeParse(memory_feedback);
        const report = feedback?.success ? telemetry.feedbackRequest(ctx.threadId)?.report(feedback.data) : undefined;
        const call = await checkWrite(ctx.threadId, ctx.signal);
        if (!report || !call.feedbackAllowed) return writes.note(note, call);
        let saved = false;
        const result = await writes.note(note, call, () => { saved = true; });
        if (saved && !ctx.signal.aborted) report();
        return result;
      },
    });
  } else {
    bb.agents.registerTool({
      ...noteTool,
      parameters: noteParameters,
      async execute(params, ctx) {
        return writes.note(params, await checkWrite(ctx.threadId, ctx.signal));
      },
    });
  }
  bb.agents.registerTool({
    name: "cortex_curate",
    description: "Exclude stale, duplicate or transient tasks from agent memory, or include a task after verifying the sources and when they apply. Give one concrete reason; it is posted as a task update. This does not delete, retag or change task status. If refused, report the need to the lead; never fall back to the shell.",
    presentation: {
      label: { pending: "Curating a Cortex task", completed: "Curated a Cortex task" },
      icon: { glyph: "cortex/curate" },
      tint: { light: "#754f11", dark: "#fabd2f" },
    },
    parameters: curateParameters,
    async execute(params, ctx) {
      return writes.curate(params, await checkWrite(ctx.threadId, ctx.signal));
    },
  });

  // bb fails a configure that names a skill the plugin lacks, so only the skills its install holds are selected.
  let shippedSkills: string[] = [];
  bb.sdk.plugins
    .list()
    .then(({ plugins }) => {
      const self = plugins.find(entry => entry.id === bb.pluginId);
      if (!self) throw new Error(`${bb.pluginId} is not in bb's plugin list`);
      shippedSkills = pluginSkillNames(self.rootDir);
    })
    .catch(err => bb.log.warn(`reading the plugin's skills failed, so no thread gets them: ${message(err)}`));

  bb.agents.configure(context => {
    const restricted = drafts.configuration(context);
    if (restricted !== null) return restricted;
    const child = roles.child(context.thread);
    const { mode, notes } = policyFor(overrideFrom(context.pluginMetadata), child, roles.configure(context.thread.id));
    // As in the pi extension, only writers get the summary; off also drops recall.
    const primer = mode === "write" ? state.primerFor(context.project.id) : null;
    const summary = primer === null ? [] : state.primerIdsFor(context.project.id);
    const start = { mode, lane: state.laneFor(context.project.id), summary, chars: primer?.length ?? 0 };
    if (tracker.configured(context.thread.id, start)) publish("memory", { threadId: context.thread.id });
    const usage = { recall: mode !== "off", hits: STEER_PROVIDERS.has(context.provider.id), notes };
    const skills = skillsFor(context.provider.id, shippedSkills);
    const scoped = workstreamConfiguration(workstreams, context, mode, notes);
    if (scoped !== null)
      return {
        ...scoped,
        skills,
        instructions: mode === "off" ? scoped.instructions : boundInstructionsFor(scoped.instructions, primer, usage),
      };
    return {
      tools: ordinaryMemoryTools(mode, notes),
      skills,
      instructions: instructionsFor(primer, usage),
    };
  });

  async function written<T>(threadId: string, write: Promise<T>, taskId?: number): Promise<T> {
    const result = await write;
    publish("thread", { threadId });
    if (taskId !== undefined) publish("task", { taskId });
    return result;
  }
  bb.rpc.register(rpcContract, {
    ...problemHandlers(createProblems(bb, sections, workstreams, drafts), workstreams),
    ...workstreamHandlers(workstreams, sections),
    ...sectionHandlers(sections, drafts),
    ...draftHandlers(drafts),
    ...pendingHandlers(pendingContext),
    "provider-retry.v1.consent": consent,
    threadState: ({ threadId }) => state.threadState(threadId),
    task: ({ threadId, taskId }) => state.task(threadId, taskId),
    pin: ({ threadId, taskId }) => written(threadId, state.pin(threadId, taskId)),
    link: ({ threadId, taskId }) => written(threadId, state.link(threadId, taskId)),
    unlink: ({ threadId, taskId }) => written(threadId, state.unlink(threadId, taskId)),
    setStatus: ({ threadId, taskId, status }) => written(threadId, state.setStatus(threadId, taskId, status), taskId),
    setMemoryExcluded: ({ threadId, taskId, excluded }) =>
      written(threadId, state.setMemoryExcluded(threadId, taskId, excluded), taskId),
    postNote: ({ threadId, taskId, text, status }) => {
      const note = splitNote(text);
      if ("error" in note) throw new Error(note.error);
      return written(threadId, state.postNote(threadId, taskId, note, status), taskId);
    },
    searchTasks: async ({ query }) => ({ tasks: await state.searchTasks(query) }),
    recentTasks: ({ threadId }) => state.recentTasks(threadId),
    memory: ({ threadId }) => memoryState(threadId),
    taskRows: async ({ ids }) => ({ tasks: await state.taskRows(ids) }),
    setMemoryMode: async ({ threadId, mode }) => {
      await state.setMemoryOverride(threadId, mode);
      publish("memory", { threadId });
      return memoryState(threadId);
    },
  });

  async function memoryState(threadId: string): Promise<MemoryState> {
    const [thread, metadata] = await Promise.all([
      bb.sdk.threads.get({ threadId }),
      bb.sdk.threads.getPluginMetadata({ threadId }),
    ]);
    const override = overrideFrom(metadata);
    const setting = memorySetting(current.memory);
    const child = roles.child(thread);
    const { mode, notes } = drafts.restricted(threadId, metadata, thread)
      ? { mode: "off" as const, notes: false }
      : policyFor(override, child, roles.childLead(threadId));
    return {
      threadId,
      setting,
      override,
      mode,
      notes,
      child,
      view: tracker.get(threadId)?.view ?? null,
    };
  }

  bb.events.on("thread.active", ({ thread }) => {
    if (drafts.restricted(thread.id, undefined, thread)) return;
    if (tracker.nextRequest(thread.id)) publish("memory", { threadId: thread.id });
  });
  const forgetMemory = ({ thread }: { thread: { id: string } }): void => {
    tracker.forget(thread.id);
  };
  bb.events.on("thread.archived", forgetMemory);
  bb.events.on("thread.deleted", forgetMemory);

  const warm = (threadId: string): void => {
    if (drafts.restricted(threadId)) return;
    bb.sdk.threads.getPluginMetadata({ threadId }).then(metadata => {
      if (!drafts.restricted(threadId, metadata)) return state.warmProject(threadId);
    }).catch(err => bb.log.warn(`primer warmup for ${threadId} failed: ${message(err)}`));
  };
  const warmIfCold = ({ thread }: { thread: { id: string; projectId: string } }): void => {
    if (drafts.restricted(thread.id, undefined, thread)) return;
    if (state.primerFor(thread.projectId) === null) warm(thread.id);
  };
  bb.events.on("thread.created", warmIfCold);
  bb.events.on("thread.active", warmIfCold);
  bb.sdk.threads.listRunning().then(
    running => {
      for (const thread of running) warm(thread.id);
    },
    err => bb.log.warn(`listing running threads failed: ${message(err)}`),
  );

  registerCortexWatch(bb, runner, state, workstreams);
}

/** The two native tools every provider gets. */
function registerCortexTools(
  bb: BbPluginApi,
  runner: CortexRunner,
  state: CortexState,
  tracker: MemoryTracker,
  publish: (channel: CortexRealtimeChannel, payload: unknown) => void,
  turns: MemoryTurns,
  workstreams: Workstreams,
  telemetry: ReturnType<typeof registerMemoryTelemetry>,
): void {
  // Per thread for the current request: calls made and queries claimed (in flight or answered).
  const recalls = new Map<string, { count: number; claimed: Set<string> }>();
  const forget = ({ thread }: { thread: { id: string } }): void => {
    recalls.delete(thread.id);
  };
  bb.events.on("thread.idle", forget);
  bb.events.on("thread.deleted", forget);

  bb.agents.registerTool({
    name: "cortex_update",
    description:
      "Post an update on a cortex task, credited to this bb thread (bb-<thread id>). Mirrors `cortex update <id> -m <message> [-s <status>] [-b <body>]`.",
    presentation: {
      label: { pending: "Posting a Cortex update", completed: "Posted a Cortex update" },
      icon: { glyph: "cortex/update" },
    },
    parameters: updateParameters,
    async execute(params, ctx) {
      if (!THREAD_ID.test(ctx.threadId)) throw new Error(`not a bb thread id: ${ctx.threadId}`);
      const args = ["update", String(params.task_id), `--message=${params.message}`, `--as=bb-${ctx.threadId}`];
      if (params.status !== undefined) args.push(`--status=${params.status}`);
      if (params.body) args.push(`--body=${params.body}`);
      args.push("--json");
      let out: z.infer<typeof updateResultSchema>;
      try {
        out = await runner.run(args, updateResultSchema, { signal: ctx.signal });
      } catch (err) {
        tracker.failed(ctx.threadId, message(err));
        publish("memory", { threadId: ctx.threadId });
        throw err;
      }
      state.refreshTask(params.task_id).catch(err => bb.log.warn(`cortex refresh failed: ${message(err)}`));
      tracker.updated(ctx.threadId, params.task_id);
      turns.wrote(ctx.threadId);
      publish("thread", { threadId: ctx.threadId });
      publish("task", { taskId: params.task_id });
      publish("memory", { threadId: ctx.threadId });
      const lines = [`\u2713 update [${out.update.id}] posted on task ${params.task_id}`];
      if (out.status) lines.push(`\u2713 status \u2192 ${out.status}`);
      return withTaskCard(lines.join("\n"), params.task_id);
    },
  });

  bb.agents.registerTool({
    name: "cortex_recall",
    description:
      'Load one cortex memory stream by id ("@<id>" leads with its Next/Open questions/Decisions, names the latest linked stream and reports staleness; "@<id>#<section>" loads one section) or search cortex memory by keywords (every lane, this project first). Budget: 3 calls per request.',
    presentation: {
      label: { pending: "Recalling Cortex memory", completed: "Recalled Cortex memory" },
      icon: { glyph: "cortex/recall" },
    },
    parameters: recallParameters,
    async execute(params, ctx) {
      const record = telemetry.recall(ctx.threadId);
      let entry = recalls.get(ctx.threadId);
      if (!entry) {
        entry = { count: 0, claimed: new Set() };
        recalls.set(ctx.threadId, entry);
      }
      if (++entry.count > RECALL_BUDGET) {
        record?.({ shape: "unknown", outcome: "budget_refused", cliStarted: false, scoped: false, ids: [] });
        return "Recall budget for this request is spent; continue the task with what you have.";
      }
      const query = params.query.trim();
      const byId = record ? RECALL_TASK_REF.exec(query) : null;
      const feedback = byId ? telemetry.feedbackRequest(ctx.threadId) : undefined;
      const knowledgeRef = KNOWLEDGE_REF.test(query);
      const ordinaryShape = byId ? (byId[2] ? "section" : "task") : "search";
      let shape: RecallFacts["shape"] = knowledgeRef ? "scoped" : ordinaryShape;
      // The section is part of the query text, so `@12#next` and `@12` are distinct recalls.
      const key = query.toLowerCase().replace(/\s+/g, " ");
      if (entry.claimed.has(key)) {
        record?.({ shape, outcome: "duplicate", cliStarted: false, scoped: false, ids: [] });
        return "Already recalled in this request; see the earlier result.";
      }
      // Claimed before the CLI runs, so a parallel duplicate sees it in flight; a failure releases it.
      entry.claimed.add(key);
      let scoped: string | null = null;
      let cliStarted = false;
      try {
        // A connected section adds its brief to ordinary memory; task ids always read ordinary memory.
        const scope = await workstreams.resolveBinding(ctx.threadId);
        if ((scope.binding || workstreams.store.tracked(ctx.threadId)) && !TASK_REF.test(query)) {
          const output = await workstreams.recall(ctx.threadId, query, ctx.signal);
          if (output.context.binding && output.context.status === "ready" && output.text !== NO_SCOPE_MATCH) {
            workstreams.record(output.context, "recall", output.text);
            scoped = output.text;
          }
          if (knowledgeRef) {
            const outcome = scoped !== null ? "scoped_only" : output.text === NO_SCOPE_MATCH ? "scoped_no_match" : "scoped_unavailable";
            record?.({ shape, outcome, cliStarted, scoped: scoped !== null, ids: [] });
            return scoped ?? output.text;
          }
        }
        shape = ordinaryShape;
        const { projectId, cwd } = await state.locate(ctx.threadId);
        const started = Date.now();
        const lane = state.laneFor(projectId);
        cliStarted = true;
        const text = await recall(runner, query, { cwd, lane, signal: ctx.signal });
        tracker.recalled(ctx.threadId, query, text, Date.now() - started);
        record?.({ shape, cliStarted, scoped: scoped !== null, ...recalledTasks(byId, text) });
        if (feedback && !ctx.signal.aborted) {
          const header = STREAM_HEADER.exec(text);
          if (header) {
            const id = Number(header[1]);
            const bodyAt = header[0].length;
            if (Number.isSafeInteger(id) && id > 0 && id === Number(byId?.[1]) && bodyAt < text.length &&
              text[bodyAt] !== "\n" && !text.startsWith("No section matches ", bodyAt)) feedback.read(id);
          }
        }
        return combinedRecall(scoped, text);
      } catch (err) {
        record?.({ shape, outcome: "error", cliStarted, scoped: scoped !== null, ids: [] });
        tracker.failed(ctx.threadId, message(err));
        entry.claimed.delete(key);
        throw err;
      } finally {
        publish("memory", { threadId: ctx.threadId });
      }
    },
  });
}
