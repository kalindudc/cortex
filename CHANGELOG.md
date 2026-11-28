# Changelog

Cortex follows [semantic versioning](https://semver.org). Each release has a section below, newest first.

## Unreleased

- **Memory finds the right pull request.** An exact repository and pull request number take priority over shorthand,
  so another repository with the same name and number is not mistaken for the one you named. Exact ticket keys
  also take priority over shorthand. A lookup that combines references and keywords prepares the index only once.
- **BB searches the ask, not the Cortex context label.** The label on the New thread context pill no longer takes
  up the search's word budget. This also applies when a save turn looks for an existing note to attach to.
- **Insights shows local memory activity in bb.** Choose 7, 30 or 90 days to see lookup outcomes, recalls and timing.
  Insights reads only when opened or requested. Recording defaults to 90 days of local metadata, without prompts,
  queries or note text. A later matching read is not proof a note helped.
- **Try agent feedback without an extra turn.** When enabled, an agent can report on a note it read in the same
  request as a save it was already making. Feedback is off by default and does not change ranking.
- **The docs start with durable memory.** The README and architecture guide show how notes carry across sessions
  and how the CLI, desktop app and agent integrations fit together.

## 0.110.3 - 2026-11-24

- **`cortex_note` can save from a thread without a lane.** A thread in a personal workspace, with no git checkout
  and no known lane for its project, could not save a document at all. An agent can now pass `lane` with an existing
  lane, also when a document belongs to another project. A lane that does not exist is refused with the list of
  existing lanes and nothing is written, so agents never create lanes. When no lane resolves, the refusal now says
  to pass `lane` instead of ending at "ask the lead".

## 0.110.2 - 2026-11-23

- **`cortex_note` says which form a call is.** A call without a task id creates a document from a title, kind
  and body; a call with one revises that task with a summary. Each field now says which form uses it, and a refused
  call names the form it was read as and the fields that form takes, instead of a raw validation dump. Agents that
  sent a revision summary with a new document read the old refusal as a dead end; now one retry fixes it.
- The tool description and the lead's fold save turn list the fields a new document needs.

## 0.110.1 - 2026-11-21

- **Leads fold member reports.** Members rarely save on their own, so after a request that received a member's
  final report and saved nothing, a lead gets one short save turn to fold the findings into a stream, save one note,
  or do nothing; at most every 30 minutes, and never for a report the lead already handled.
- **Sending a flare no longer makes a thread a child lead.** Only visible child threads count, so builders and
  other members that send flares no longer get save turns.
- **Document revisions are one write.** A revision's edit, its summary and the check that the task is not in review
  or done now commit together (`cortex edit --message --as --unless-status`); an older daemon refuses them.
- **Similar tasks are similar.** A new document lists only tasks whose titles match it, this lane first, instead of
  tasks that share common words in their bodies.
- **Clearer cards.** The several-tasks card groups only what the message's own thread did, keeps titles readable
  and says "this thread"; a document saved excluded says so, and curation results no longer end in two full stops.
- Curating memory no longer counts as saving the work, so a request that changed files still gets its save turn.

## 0.110.0 - 2026-11-21

- **Agents keep notes in cortex.** In bb, agents can save and revise documents with `cortex_note` (a note, plan,
  research or decision) and keep memory tidy with `cortex_curate`, which excludes a task from memory or includes it
  again, with a reason. Threads started by another thread get both tools under Automatic memory, and a child thread
  that starts its own threads now gets the automatic save turn. Choosing Look up only or Off still withholds them.
- **Guarded against runaway memory.** Each thread may save two new documents an hour (one in a thread another
  thread started), ten revisions and five curations, and each lane lets at most ten new agent documents into memory
  a day; past that, documents are saved excluded with the reason. Saving lists similar tasks, an exact repeat is not
  saved twice, documents in review or done are not edited, and only a git checkout or the project's known lane names
  the lane. The new Agent documents in memory setting pauses agent documents entering memory.
- **Exclusions say who and why.** `cortex memory exclude|include <id> -m "<reason>"` records the author and reason in
  the same write, `cortex add --memory-excluded` saves a task already out of memory, and `cortex memory excluded` and
  the task JSON show who excluded a task, when and why.
- **Cortex in bb chat.** Cortex tool rows get their own icons, labels and colours, and each write ends with a task
  card showing its kind, status, memory state and the latest action with its reason, with buttons to exclude or
  include it, change its status or open it. `::cortex{ids="…"}` shows several tasks, grouped by what the thread did.
- **One bundled skill.** The cortex skill teaches the new tools and how to write a research note. `cortex-research`
  is retired, and `cortex agents install` deletes installed copies.

## 0.109.2 - 2026-11-21

- **Two bundled skills instead of four.** Cortex no longer ships the `cortex-planner` and `cortex-implementer`
  skills; `cortex` and `cortex-research` remain. `cortex agents install` deletes the installed copies from
  `~/.agents/skills` and from the bb plugin, and leaves other skills alone.
- **Needs you does less work on busy threads.** The bb plugin no longer re-reads Needs you and its badge every time a
  run ends, a message is sent or a title changes. It reads again only when a section, workstream or draft changes,
  and callers share one read.
- **Opening a thread's Cortex panel is quicker.** The context chip no longer forces the browser to lay out the page
  on every render, which was the largest single frame when the panel opened.

## 0.109.1 - 2026-11-16

- **Problems sit in the review list.** Needs you lists problems as rows in "to review", blocking ones first, before
  suggestions, with one selection and J and K across both. Selecting one opens its fix in the detail pane, as a
  suggestion does, instead of a separate block above the list.
- **Each entry that never reaches a thread gets its own row and fix.** The row says why: a duplicate, a topic the
  section doesn't share, or a target it doesn't have. Fix it with Archive duplicate, Move to shared basics, Ignore
  here or Archive, each with Undo where it can be undone. When only the titles match, the detail pane shows the
  copy already in the brief with the wording differences, so you can compare before archiving either.
- **A "Never reaches a thread" badge** marks those entries in All knowledge and entry detail.

## 0.109.0 - 2026-11-16

- **A brief problem never blocks a message.** A brief too big for bb's starting instructions refused every message
  in its section, including ones to running threads and plugin messages. Now the thread runs without the brief, and
  Cortex says why.
- **Problems are cards you can act on.** Needs you lists lasting problems above suggestions, blocking ones first,
  and the sidebar count includes them. Each card says what is wrong, what it stops and offers the fix, such as
  Archive the largest entry, Remove from required, Retry connection, or Retry and Dismiss for a failed takeaway or
  draft. The same card replaces the red error text on the section page; the New thread row and the Memory tab link
  to it.
- **Approved entries that never reach a thread are listed.** An entry filed under a topic no section shares, or scoped
  to a host or environment no section targets, now shows as a card naming why.
- **Set where it applies.** An approved entry whose environment or host is unknown can be given one; Cortex saves a
  corrected copy that replaces the entry. Only unknown values can be filled in this way.
- **Briefs fit and chain.** Briefs drop bookkeeping fields agents don't use, so about twice as much knowledge fits.
  bb's starting instructions carry whole entries, required ones first, and an index of the rest; Pi, Claude Code and
  Codex get the full brief with your first message, and other agents load entries by id.
- **Budgets have no upper limit.** Set any budget from 128 tokens up; saved budgets are never changed by a reload.
- **Memory summaries stop retrying removed worktrees,** instead of logging the same failure again and again.

## 0.108.2 - 2026-11-16

- **Queued messages no longer fail as a turn ends.** bb sends a queued message as soon as the thread's turn finishes,
  and Cortex's notice that the turn had ended could arrive mid-send. Cortex then rejected the message with "Cortex
  thread context is not resolved" until bb retried it, or, a moment later, sent the next run without its section's
  brief. A turn's end now only clears context prepared before it.
- **A clearer message when context really changes mid-send.** If the thread's section, environment or shared knowledge
  changes while a message is being sent, Cortex says bb will send it again shortly with the new context, instead of
  pointing you to the Memory tab or a fresh session.
- 0.108.1 was tagged but not published: a desktop test of the post-update box waited a fixed 60 ms for focus,
  which a busy macOS runner missed. The test now flushes the update before checking; the app itself is unchanged.

## 0.108.1 - 2026-11-16

Tagged but not published; its changes ship in 0.108.2.

## 0.108.0 - 2026-11-14

- **Queued answers no longer fail when Cortex refreshes their context.** A concurrent context preview no longer
  causes the bb plugin to reject a valid message with “Cortex thread context is not resolved”. Changes to the
  thread's actual scope still prevent stale context from being delivered.
- **Open a task from a link.** The desktop app registers the `cortex` scheme, so a `cortex://app/task/42` link in a
  web page, document or another program opens task 42 in the app, starting it when needed; `#<heading>` opens that
  heading.

## 0.107.1 - 2026-11-12

- **Cortex's row on bb's New thread screen folds out of the way.** It starts as a small Cortex chip at the left of the
  message box, which shows how many changes you made for this thread. Click it to see and change what the thread
  starts with, and use the arrow at the row's left to fold it back. It stays folded or open as you last left it, and
  a refused send opens it so you can fix it.

## 0.107.0 - 2026-11-12

- **See what a new thread starts with before you send.** On bb's New thread screen, a Cortex row above the message
  box names the section and sums up its brief, for example "1 entry · ~313/400 tokens · + memory · 1 held". Open it
  for every entry, what is held back and why, and the memory that goes in too. Leave entries out or edit them for this
  thread only; a Cortex pill in your message carries the changes, and the send is refused if the section or the
  knowledge changed meanwhile. The section menu files the thread in another section, or clears it.
- **A dispute with an archived entry no longer blocks approval.** A conflict only counts while the other entry is
  still active, so Review offers Approve this instead of choices that could never succeed, and a refused choice says
  in plain words what to do next.
- **Bring archived knowledge back.** Archived and rejected entries offer Restore to review, and entries that were
  approved before also offer Restore and approve. Archive and Reject come with an Undo.
- **The Cortex page keeps your place.** Coming back from another thread returns to the same section, tab, entry and
  scroll position, and Review, Library and the thread's side tabs remember what you had selected.
- **Edit dialogs fit their text.** The text box grows with its content, up to the height of the window, and sits
  beside the change preview instead of above it.
- **Tabs and buttons look clickable.** Every tab strip shares one style with a hover change and a visible active tab,
  and everything clickable shows a pointer.

## 0.106.0 - 2026-11-12

- **The Cortex page in bb is redesigned.** It opens on an Overview of every section and its brief, instead of a
  "need you" count, and that Overview replaces the Bindings page. Review is its own screen: a queue on one side and
  the decision on the other, with J and K to move and number keys to choose. A shared workstream's knowledge and its
  edit history are now tabs on its section, and a small Workstreams list keeps shared and archived ones within reach.
- **Each section shows its brief as a budget bar.** Every entry that goes to new threads is a segment, and notices
  are hatched. Suggestions sit inside the brief with Accept, Edit and Reject beside their source quote. Entries that
  are held back say why in a few words, such as "Environment and host unknown", and offer the fix that applies.
- **Honest delivery wording.** When a brief is over budget, missing required knowledge or unavailable, every screen
  says it sends nothing and why, instead of counting entries as going in.
- **Drafting moves to a side card** with a five-step progress bar, and a Drafts tab holds the history.
- **Disconnect can be undone** from a toast, against the revision the disconnect returned.
- **The thread context page reads as text,** not JSON, with an Exact text view, its changes and its history. The
  thread's Memory tab has a four-way mode control and the same budget bar, and the Cortex task tab has a status track.
- **A compact sidebar.** Rows are as dense as bb's own lists, the shared section shows its brief under its name, and
  sections that share nothing fold under "Not shared". Touch-size targets apply only on a touch or narrow screen.
- **Icons show as intended.** Several icon names were not in bb's icon set and drew a lightning bolt instead.

## 0.105.5 - 2026-11-12

- **Start drafting works.** bb refused to create the drafting helper ("startedOnBehalfOf requires an originKind"),
  and Cortex's own dispatch check then refused the helper's setup step, so no draft could start on any model. The
  helper is now created as an ordinary hidden child of the source thread, and its inert setup step is allowed only
  while its draft waits for it. A real draft on bb now runs, is checked against its source and saves its suggestions
  for review.
- **A refused or lost helper no longer blocks the section.** When bb refuses the helper, or no helper exists once the
  draft's deadline passes or you press Stop, the draft ends with nothing sent and the section can start another.
- **Pi models can draft.** Pi runs only with full access, so the dialog shows a warning and Start waits until you
  confirm full access for that draft. Providers without service tiers no longer receive one.

## 0.105.4 - 2026-11-12

- **Choose the model for each draft.** Draft from a thread now has bb's model picker, with every provider you have
  enabled. It starts from your Drafting setting; a different choice applies to that draft only and leaves the setting
  unchanged. Changing the model after a preview asks for a fresh preview, and the dialog says what Start is waiting for.
- **Drafting accepts a model saved without a service tier.** bb's model picker leaves the tier out until you pick
  one, and drafting refused such a choice with "Choose a concrete service tier". It now uses bb's standard tier, shows
  it in the preview before Start and keeps it fixed for the job, so a draft never picks up a faster, costlier tier
  from project defaults. A tier you chose explicitly is kept as before.

## 0.105.3 - 2026-11-12

- **Draft from a thread works on Pi and Claude Code threads.** Those threads list finished messages without grouping
  them into turns, so drafting found nothing to use. Cortex now confirms each turn finished from bb's own record of
  it, and still leaves out unfinished and interrupted turns. A thread's first message is still left out, because bb
  gives it no turn to check against. Messages sent while a turn was running are accepted too.
- **Choosing a source thread is clear.** The chosen thread is marked, the list scrolls when a section has many
  threads, and a refusal appears beside the list instead of below the dialog.
- **The context row stays put.** It no longer disappears after Cortex reloads while memory is on, and it stays above
  the composer in wide panes, where bb's context card can be closed.

## 0.105.2 - 2026-11-11

- **The context row never clips its text.** When the composer row is crowded, the Cortex summary shows the full
  line, then just "Cortex", then only its icon, choosing by what actually fits instead of fixed widths. Text is never
  cut off, and the icon alone takes the least room.

## 0.105.1 - 2026-11-11

- **Connected sections keep ordinary Cortex memory.** Threads in a section with a shared brief again get the memory
  summary, matching tasks, `cortex_recall` across all Cortex memory and memory save checkpoints. The section brief is
  added beside them and is never clipped to make room. Another workstream's knowledge still needs an explicit grant.

## 0.105.0 - 2026-11-11

- **Section-first setup in bb.** Connect a real section to a new or existing shared brief, see its threads and
  manage the connection from one place. Listing threads does not import their conversations, and changing the
  brief does not rewrite running sessions. Cortex uses its Brain SVG without automatically renaming native bb sections.
- **Save takeaways from messages.** Capture a message or selected passage with a verified source, or write a
  takeaway manually. Review and edit each suggestion's wording and applicability without losing its identity,
  source or revision. Uncertain saves retain their original request rather than silently starting another.
- **Choose a model for background drafting.** Cortex's Drafting settings use bb's native provider/model picker.
  Preview completed excerpts from one section thread before starting a bounded draft. Findings await individual
  review; nothing is accepted or adopted as a Rule automatically. Stop, inspect progress and recover partial
  results without requesting another model turn. The helper omits Cortex tools and memory, not native-provider tools.
- **Keep conversations quiet and edits intact.** The context row shrinks to one icon when space is tight and can
  still be closed and restored. Background updates and read failures preserve dialogs, typed text, focus and
  selection; stale writes and mismatched responses retain the original intent for explicit recovery.
- **Guarded knowledge transactions and recovery.** Proposal IDs and reviewed acceptance support exact retry
  recovery without overwriting an occupied ID. Historical no-save results retain their canonical identity and
  state. Candidate kind and applicability edits stay unapproved, and changed or uncertain queued draft input is
  preserved instead of being discarded during cancellation.
- **Recheck startup scope while preparing context.** Withdrawn granted knowledge and thread/environment changes
  invalidate in-flight preparation. Unresolved startup context never silently falls back to unrelated memory.
- **Known drafting limitation.** Drafting can refuse completed threads when bb returns their messages outside a
  grouped turn. Section context, manual takeaways and message capture remain available while this is fixed.

## 0.104.0 - 2026-11-11

- **Shared context for bb sections.** Connect a section to a workstream so related threads, including children,
  start with approved knowledge for their topic and target environment. Startup context contains short claims and
  source references; full captured evidence is available on demand. Other workstreams and historical tasks need
  an explicit sharing grant.
- **Review knowledge before it becomes guidance.** Suggestions wait for approval. Conflicts, expired observations
  and unavailable volatile sources are held back with notices instead of actionable claims. Revisions, source
  evidence, supersession and thread-only changes make the affected scope visible. Exact duplicates can reuse
  existing knowledge; differently worded suggestions still need review, not an automatic similarity judgment.
- **A new Cortex interface in bb.** Needs you, Workstreams, Library and Bindings bring review and navigation into
  one page. The Cortex and Memory tabs retain task actions and add exact context previews and history. Collapse
  the context row or hide it completely; the thread menu and Memory tab restore it, with a saved per-thread choice.
- **Prepare context without sending it.** Inspect the exact text, put it in the composer as an unsent draft, and
  distinguish current shared knowledge from changes for this thread. Context history records returned or sent
  text without claiming the agent used it. Oversized startup context is refused before dispatch, never clipped.
- **Workstreams in the CLI and API.** `cortex workstream` manages canonical knowledge, scoped reads and revisioned
  changes; backup and restore include their history. Ordinary Cortex task memory, ranking and child updates keep
  their existing behavior.

## 0.103.1 - 2026-11-10

- **Pull requests link their memory.** A request that names a pull request, as a link, `owner/repo#12` or a forge
  key such as `github:owner/repo#12`, now lists the streams that cite it first, such as an earlier review of the same
  pull request. The link, the key and the phrase "review the pull request" no longer become search words.
- **`cortex 908` names a task.** "read cortex 908" links task 908 like `cortex show 908` does. Versions and counts
  such as `cortex 0.103.1` or "Cortex 3" do not.
- **Journals rank last among linked streams.** A daily journal mentions every ticket and pull request of its day, so
  it now comes after the other streams that mention the same key.

## 0.103.0 - 2026-11-05

- **Memory linked to the request comes first.** A task the request names (`@42`, `cortex show 42`), what a bb thread
  it mentions worked on, and streams naming its ticket key (`LANE-8`) now lead the hits, marked as linked, before
  keyword matches. Ids such as `thr_…` or `wk_…`, and identifiers inside pasted code, no longer pull in streams.
- **Fewer memory hits nobody reads.** In bb, wake-ups, Shuttle notices, Loom messages and other plugin messages no
  longer look up memory, and a minion or workflow agent gets only the tasks its brief names and its starting
  thread's streams. Later requests look up only when they ask for earlier work: "last", "latest" and "again" no
  longer count. A session's own streams come back only when it names them, and finished digests or streams long out
  of sync rank after the rest.
- **The save turn names the right stream.** Only streams an agent wrote to count as the ones it works on, not ones
  it just read, and in bb they survive a restart of bb or the plugin.

## 0.102.2 - 2026-11-02

- **A seamless title breadcrumb.** The banner now meets the sheet's top and side edges, so scrolled text cannot peek
  through a pixel gap. Its lower edge and keyboard caret clearance are unchanged.

## 0.102.1 - 2026-11-02

- **Scrolling paper and a quiet title breadcrumb.** The task's dots, grain, title, metadata and body scroll together
  in Read, Edit, Split and Activity. Once the title leaves view, a small breadcrumb keeps it visible; click it to
  return. Long titles are no longer clamped, and keyboard editing keeps the caret below the breadcrumb.
- **Reliable reading position.** The body renders and its reading position restores before paint, so switching tabs
  or modes cannot reset a scroll you just made. The tests also wait for enough scrollable content before attempting it.
- 0.102.0 was tagged but not published because its new scrolling tests failed on Linux. These fixes ship in 0.102.1.

## 0.102.0 - 2026-11-02

- **Paper that scrolls with the task.** The dots and grain now move with the title, metadata and body in Read,
  Edit, Split and Activity. The editor and preview share the sheet's vertical scroll instead of separate panes.
- **A quiet title breadcrumb.** The title scrolls away naturally, without a clamp or hover expansion. Once it leaves
  view, a small breadcrumb keeps the task title visible; click it to return. Keyboard editing keeps the caret below it.

## 0.101.2 - 2026-10-22

- **Status colours in bb.** In the bb plugin's Cortex tab and task chip, drafts are now grey and open tasks are
  blue. Before, drafts were blue and open tasks grey.

## 0.101.1 - 2026-10-21

- **A paper look for the desktop app.** The app now looks like paper on a desk. The document and the full panels
  (Settings, Lanes, Tags, Backup and Agent tools) are sheets with a faint dot grid and slightly uneven edges, and the
  side panel's sections are plain cards. Dark mode becomes night paper, a warm charcoal; high contrast keeps its 7:1
  text and drops the grain and dots.
- **Writing type.** Titles, prose, task names and agent updates are set in Literata. The Markdown editor uses
  iA Writer Mono with faint line numbers, so tables and lists still line up. Both fonts ship with the app and never
  load from the network.
- **Activity reads like notes.** Each update is a dated note down one page instead of a boxed card, with the
  composer at the end.
- **Hand-drawn diagrams.** Mermaid diagrams are drawn in a pen-sketch style in the current palette's ink, and redraw
  when you switch between dark and high contrast.
- 0.101.0 was tagged but never published: two of its new narrow-window desktop tests measured the layout on Linux
  before the app had switched to it. The tests now wait for the switch; the app itself is unchanged.

## 0.101.0 - 2026-10-21

Tagged but not published; its changes ship in 0.101.1.

## 0.100.0 - 2026-10-21

- **The desktop app alone.** The install script takes `CORTEX_NO_CLI=1` to install only the desktop app, for when
  Homebrew provides the CLI. It then restarts the daemon with the `cortex` already on your PATH.
- **Homebrew.** After `brew install`, the formula prints the command that installs the desktop app of the same
  version. The README now taps first (`brew tap kalindudc/tap`), because current Homebrew installs only from taps you
  have added.

## 0.99.1 - 2026-10-21

- **Cortex in bb for every provider.** The bb plugin gives pi, Claude Code, Codex and every other provider the same
  `cortex_update` and `cortex_recall` tools, usage notes and memory summary. Inside bb the pi extension steps aside
  for the plugin; plain pi, and a `pi -p` run from a bb thread's shell, keep the extension as before.
- **Recall and saving in bb.** A thread's first request, or one that asks about earlier work, brings the matching
  tasks as a hidden message in pi, Claude Code and Codex threads. After a request that changed files and saved
  nothing, a thread that saves memory gets one hidden save turn, as in plain pi.
- **Skills for Claude Code.** The bb plugin carries the cortex skills and gives them to Claude Code threads, which do
  not read `~/.agents/skills`.

## 0.99.0 - 2026-10-21

The first public release.

- **CLI and daemon.** One `cortex` binary for tasks with lanes, tags, priorities and the draft, open, review, blocked
  and done statuses. Every update is credited to the agent session or person that posted it, and every command has
  stable `--json` output. A small daemon serves your database over a private Unix socket, so every client sees each
  change live. Backup and restore are built in.
- **Desktop app.** The task list by lane, a Markdown editor beside its preview, each task's activity, an inbox of status
  changes and a command palette, for macOS and Linux. It raises a notification only when an agent is blocked.
- **Agent memory.** Tasks double as memory, so an agent can search and load what earlier sessions left. You can keep
  chosen tasks out of memory.
- **Agent integrations.** `cortex agents install` adds the cortex skills, plus the pi extension and the bb plugin when
  you use them.
- **Packages.** Each GitHub Release has the CLI for macOS and Linux on x64 and arm64, the desktop app as a dmg and a
  zip for macOS and as an AppImage and a deb for Linux, a checksum file and an install script. A Homebrew formula
  installs the CLI with `brew install kalindudc/tap/cortex`.
