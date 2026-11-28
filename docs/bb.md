---
budget: 160
sources: [integrations/bb/, src/commands/agents.ts, src/commands/workstream.ts, src/bbPlugin.ts,
  src/bbPluginSource.ts, src/extensions/pi.ts]
---
# Cortex in bb

Cortex gives bb threads durable task memory and connected sections a brief of approved takeaways. Overview opens the
shared workspace; each thread's Cortex and Memory tabs show its tasks and what context it can receive.

## Install and upgrade

`cortex agents install` writes the plugin embedded in the Cortex binary to `~/.config/cortex/bb-plugin`, installs
its npm dependencies and registers it with bb. Repeating it changes only what differs; `cortex agents status`
shows those differences. `cortex agents reset` removes and replaces the plugin, resetting its settings.

When upgrading, stop an older daemon with `cortex stop`; never point the plugin at another production database.
Settings stay in bb. Reload after changing the executable path. Appearance settings do not share or erase context.
Pause agent documents to stop new inclusions and revisions to included documents. Local activity recording is on
by default and omits prompts, queries and task text. Turning it off drops pending events; saved rows still expire.

## Connect a section to a workstream

Open Cortex, choose a section and share context there. Confirm a new workstream or reuse an existing one;
a matching name alone connects nothing. Several sections can use the same brief, including across repositories.
Connecting imports no conversations and does not update running sessions. New threads in that section receive
eligible context automatically, without a separate Attach step. A preview is not proof of provider delivery.

Cortex marks sections only with its Brain SVG in its own list and composer; bb section names stay unchanged, with no
emoji prefix. An unsectioned child inherits its starting thread's connection; a deliberate thread-specific connection
wins. Moving or disconnecting a section does not delete the workstream or erase text already in a running conversation.

A blank topic includes the workstream's shared basics. Choosing a topic adds approved knowledge saved under that
exact topic. Choose a target environment and, where relevant, a target host or cluster explicitly: your development
checkout and the machine running the agent are not deployment targets. An unknown target is not a wildcard.

## Draft from a thread

Pick the model in Drafting settings, or in the dialog for one draft; the default is the source thread's model. Choose a
thread in the connected section and inspect excerpts from its finished turns (never its first message, which has no turn
to check) and the model before Start. The preview is not the whole conversation or proof of provider use. Suggestions
await your individual review; nothing is adopted automatically. After reload, check the original request. Stop requested
is not stopped; partial saved results remain linked. Save recovery reuses the original result. The helper omits Cortex
tools and memory and uses accept-edits where offered; for a provider that runs only with full access, such as Pi, Start
waits until you confirm it for that draft. Provider-native tools and other plugins are not a security sandbox.

## Review saved knowledge

Save a message or selected passage as a takeaway, or write one from the thread's context controls. Message capture
checks the source; a rendered selection that cannot be matched offers whole-message or manual recovery instead. Review
wording, scope and sources before acceptance. Saving for review keeps the suggestion's identity and choices without
approval; unknown scope still blocks acceptance. A human can explicitly adopt a Rule, never by quote alone. Source
authorship and reachability are reported metadata, not authentication or proof that a claim is true now. Needs you lists
lasting problems as review rows before suggestions, one per unreached entry, with reasons and fixes also in All
knowledge and entry detail: archive duplicates, move unshared topics to shared basics, or Ignore here, with Undo. Set where it
applies replaces an approved entry's unknown scope with a corrected copy. The list and badge refresh on shared changes
and reconnect. Requests reuse healthy results for up to 30 seconds; Ignore here always checks the latest entry revision.

Agents' bounded suggestion allowance per active run counts no-save results and failures, not your reviews or updates.
Keep one accepted source rather than saving another summary for each thread. Attach repeated evidence to existing knowledge.
Exact duplicates can produce a no-save result; related suggestions help compare and consolidate. These are bounded hints,
not a semantic duplicate detector or confidence score. Different subject keys and superficially different sources still need human judgment.

Report competing factual claims as a conflict. Automatic context withholds their actionable wording until review, carrying
only notices and source references. Supersession is explicit and revision-checked; agent evidence cannot cancel a human prohibition.
Expired observations need review: a new observation becomes a suggestion without changing the old claim's timestamp.

Archive keeps knowledge as history, out of future context. Archived or rejected entries can Restore to review; previously
approved archived entries without live conflicts can Restore and approve. Archive and Reject offer Undo; disputed entries return to review.
Forget removes current and revision text but keeps a tombstone. It cannot be undone; superseded entries need a separate replacement decision.
Neither erases exports, backups or already-sent text. Read the Forget confirmation first.

## Inspect or change a thread's context

The Memory tab shows the workstream, topic and targets, what is selected, what stays out and why, and the exact text for
the thread. Budgets have no upper limit: bb's starting instructions hold whole entries, required first, and an index of
the rest; Pi, Claude Code and Codex get the full brief with the first message. A brief problem never blocks sending.

On bb's New thread screen, a Cortex chip on the left opens into a row previewing the picked section's brief and ordinary
memory; it remembers whether you left it open, and a refused send opens it. A remembered pick is marked, not verified
placement. Its menu files the draft in a section, unpinned, or clears it. Edit or leave entries out for this thread;
removing the pill restores normal context, and Put back restores its section and changes. A send with changes is refused
if the section or knowledge changed; the row offers recovery. Shared edits are revision-checked. The task action Exclude
from automatic memory is task-wide, not thread-only. Reads by ID still work, and exclusion cannot take back text a
session already has.

Prepare context inserts a visible draft for you to inspect and send. Preparing a draft is not delivery. A reference adds
information; it cannot replace a running session's earlier text. Start a fresh thread when a clean context is needed.
Context history keeps returned recall text and accepted sends, never proof of use. Other workstreams need a human grant.

Insights reads local aggregates on demand for the last 7, 30 or 90 days. Retention (90 days by default) and the row
cap can shorten what it sees. No observations is not zero activity; a later matching read is not proof of use.

## Keep conversations clear

The composer summary shrinks with available space, down to one icon that opens its details, and stays in wide panes
beside bb's context card. Collapse or close it per thread (it survives reloads) and restore it from the thread action or
Memory tab; the global default hides it without disabling memory. Closing it changes presentation, not sharing.

## Work with tasks

Open the Cortex tab from the thread panel, task shortcut or a `::cortex{id="529"}` card in a reply. Its switcher lists
tasks the thread updated and any manually linked by search or ID. Pin a focus task or follow the most active one.
A task the thread posted to cannot be unlinked; removing a manual link does not delete the task.

Overview folds the body; Activity shows source threads and updates. Cards show receipts and let you open a task,
change status or curate without a reason. The task tab shows progress and source checks, not factual verification.

## What agents receive

Under Automatic, threads you start and delegates with visible children get a primer and save turns; hidden helpers
don't make a lead. Other delegates save and curate manually. Look up only omits document tools and save turns; Off
omits recall. Updates work in all modes. Revisions commit their summary with the edit and refuse review or done
tasks. Excluded saves record a reason. New documents use the checkout's or project's lane, or an existing lane named.

A lead may get a fold checkpoint without changing files. Routine or already-saved findings need no write.
Agent feedback is off by default. To try it in bb's Pi sessions, enable it with activity recording, reload Cortex
and start a new session. Either setting off stops recording. If an older session still sends the field after reload,
omit it. A report needs a same-request read and an intended save. Silence is not a judgment; reports don't affect ranking.

Bound threads can propose findings, not approve them or grant sharing. The thread determines scope, not tool arguments.
Claude Code gets skills from the plugin; others read installed skills. The pi extension steps aside inside bb.

## Under the hood

The independent npm package `integrations/bb/` uses the public SDK, Node and declared dependencies. It reads tasks
and knowledge only through the CLI. `src/bbPluginSource.ts` embeds it at build time; tests compare bundled files.

- `workstream-contract.ts` validates RPC and CLI boundaries. `workstream-cli.ts` uses the current-entry command for
  canonical knowledge, not the oldest history revision. JSON mutations use stdin and `--input=-`.
- `workstream-store.ts` stores bindings, preferences, grants and frozen context history; `workstreams.ts` composes
  eligible context using `workstream-policy.ts#HOST_BUDGET_TOKENS`. `sections.ts` and `section-store.ts` keep connection/capture intent and legacy title-mark ownership,
  not another canonical knowledge database. Intended IDs are persisted before cross-store writes.
- `workstream-agents.ts` prepares scope at dispatch, caches configuration and registers read/propose tools. Dispatch
  checks scope revisions, not cache identity; a run's late idle notice ends only older preparation. A brief that
  cannot be delivered never blocks a message: the thread runs without it and its instructions say why.
- `cli.ts` validates CLI output, `state.ts` caches links, checks and primers, and `watch.ts` invalidates reads.
  `memory-writes.ts` caps hourly writes; `memory-write-store.ts` stores lane slots and exact replay receipts.
- `draft-service.ts` owns durable helper intent and recovery; `draft-validation.ts` verifies sources and suggestions.
- `memory-threads.ts` counts only visible children by parent or lifecycle owner. `turns.ts` keeps first-user and cued
  lookups and the starting-thread path for children. Matching and save candidates skip the marked Cortex pill, not ordinary prose.
  A successful writer can get one save turn when no memory was written and no message is queued. File changes take
  priority over folding; `integrations/bb/turns.ts#TURN_LIMITS` bounds reports and cooldown. Workstream routing leaves ranking alone.
- `memory-telemetry.ts` batches plugin database writes and returns bounded aggregates. Thread keys are pseudonyms,
  not anonymization. Known hidden helpers are excluded; feedback stores a disposition, not the task ID or body.
- `app.tsx`, `ui/` and `panel/` use host UI and theme. Keyed shared reads refresh affected views and preserve in-progress edits.

## Rules to keep

- No production database, real bb mutation or real npm invocation in tests; use temporary data and fakes:
  `test/integration/isolation.test.ts`, `test/integration/cli/agents-bb.test.ts`.
- Keep generic discovery and child behavior, bounded recall and explicit updates:
  `integrations/bb/server.test.ts`, `integrations/bb/turns.test.ts`, `integrations/bb/memory.test.ts`.
- Preserve current-state reads, source-role distinctions, approval/CAS and applicability guards:
  `test/unit/workstreams.test.ts`, `test/unit/workstreams-api.test.ts`, `test/integration/cli/workstreams.test.ts`.
- Test concurrent previews, real scope invalidation, CLI boundaries, context refusal, history and visibility:
  `integrations/bb/workstream-agents.test.ts`, `integrations/bb/workstreams.test.ts`, `integrations/bb/sections.test.ts`,
  `integrations/bb/cli.test.ts`, `integrations/bb/app.test.tsx`, `integrations/bb/section-ui.test.tsx`.
- The Cortex pill grants nothing by text; only its recorded selection applies, once: `integrations/bb/pending-context.test.ts`.
- `pnpm run test:bb` tests and typechecks the installed plugin package; root tests cannot replace it or prove live provider behavior.
