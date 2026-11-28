---
budget: 250
sources: [src/cli.ts, src/daemon.ts, src/commands/serve.ts, src/commands/watch.ts, src/server.ts, src/api.ts,
  src/client.ts, src/contracts.ts, src/subscription.ts, src/events.ts, src/ownership.ts, src/paths.ts, src/store.ts,
  src/backup.ts, src/workstreams.ts, src/desktop/bridge.ts, src/desktop/daemon.ts, integrations/desktop/main.ts,
  integrations/bb/cli.ts, integrations/bb/watch.ts, src/extensions/pi.ts]
---

# How cortex works

You and your agents can open the same tasks from the command line or the desktop app. The data lives on your machine.
A daemon, or background process, lets every open window see a change as it happens. If you're changing Cortex,
start with [Under the hood](#under-the-hood) and [Rules to keep](#rules-to-keep).

## The big picture

![Cortex architecture: bb and standalone pi call the CLI. The CLI uses the daemon or runs in-process. The desktop renderer goes through desktop main, which uses the private socket. Both command paths use Store.](images/architecture.svg)

- **CLI with a daemon.** The CLI sends a request over a private Unix socket, a file-like endpoint for your user.
  The daemon uses its Store to read or write SQLite. There is no network listener or account.
- **CLI without a daemon.** The command takes a lease, an exclusive lock among Cortex processes, and runs the same
  request handlers and Store in its own process. It closes the Store and releases the lease when it finishes.
  Another offline command waits for the lease rather than opening the database at the same time.
- **Desktop.** The renderer draws each window. It sends requests to the main process over checked inter-process
  communication (IPC). Only main uses the socket. Live events travel back from the daemon through main to the window.
- **Agents.** The [bb plugin](bb.md) and the [standalone pi extension](memory.md#what-you-see-in-pi) run CLI commands,
  not database queries. When bb bridges its Cortex tools into its pi runtime, the standalone extension steps aside.

## What happens when you run a command?

When you run `cortex add "fix the login bug"`, it looks for the daemon serving your database. If it finds one, it
sends one create request and prints the result. The daemon publishes the change after the write commits. If there
is no daemon, `cortex add` uses the in-process path instead. It does not start a daemon.

Desktop main runs `cortex serve` to attach to or start the daemon. Quitting the app leaves it running.
`cortex watch` starts it when needed to follow changes, including for the bb plugin. `cortex stop` stops only
this database's daemon. Open windows reconnect when it restarts.

## Where does your data live?

- In one SQLite file, `~/.config/cortex/cortex.db` (it follows `XDG_CONFIG_HOME`). `CORTEX_DB` points cortex at
  another file; tests and the dev sandbox use it so they never touch your real data.
- SQLite runs in WAL mode (write-ahead logging: changes go to a `-wal` file first, so readers never block the
  writer). The `-wal` and `-shm` files beside the database are normal.
- `cortex.db.owner.lock` decides which process owns the database (see "One owner at a time"). Never delete it.
- `cortex.db.daemon.json` tells commands where the running daemon is. Its socket lives in a private runtime directory.
- `cortex doctor` shows the path, whether a daemon runs and any pending migrations, and changes nothing.

### How does the schema upgrade?

New tables and indexes appear automatically whenever cortex opens the database for writing. Changes to existing
tables are table rebuilds, applied only by `cortex init`; until you run it, cortex warns that migrations are pending.
For each rebuild init backs up the database, checks the result (row counts, integrity, foreign keys) and drops the
old table only when every check passes. A rebuild needs the database alone, so while a daemon runs, init asks you to
`cortex stop` first. Every past rebuild stays in the code, so a database from any earlier version still upgrades.

## Why a daemon?

A live stream lets windows see a write as it happens rather than on the next poll. That is why a normal command
uses a running daemon instead of opening the database beside it: a write that bypasses the daemon cannot reach
its event stream.

## What happens when two writers collide?

Agents and app windows can write the same task at the same time. Cortex treats them differently on purpose:

- CLI writes, which agents use, are last-writer-wins; `cortex edit --message --unless-status` adds an update in one write.
- Desktop app edits are guarded per field. Each field of a task (title, body, priority, lane, status) carries a
  version, and a save sends the version you last saw. If someone changed that field meanwhile, nothing is written:
  you see a conflict, your input is kept, and you choose to keep yours or take theirs. Lane and tag edits work the
  same way. Different fields never conflict: you can fix a title while an agent changes the status.

```
you open task 12 and start rewriting its body
an agent runs:  cortex edit 12 -b "new plan"
you save        -> conflict: the body changed since you opened it; your draft is kept
```

Why not guard only the title and body by comparing their text? Status, priority, lane and the lane and tag edits
would then have no guard, and one writer could still silently undo another.

## One owner at a time

Only one cortex process owns a database at any moment: the daemon while it runs, or a single command for the length
of its work when none runs. Ownership is a lease: a lock on `cortex.db.owner.lock` that the operating system releases
the moment the owner exits, even if it crashes or is killed. So a crashed daemon never leaves the database locked;
the next command or daemon takes over and cleans up after it. For you, this means:

- While a daemon runs, every command goes through it. `cortex reset` stops it for you; `cortex restore` asks you to
  `cortex stop` first.
- The lease keeps cortex processes from stepping on each other. It does not stop other programs, such as a `sqlite3`
  shell, from opening the file.
- Upgrading from a binary older than the database-scoped daemon? Stop its daemon with the old binary first. This
  cortex no longer looks for one (every current daemon publishes its metadata), so one left running goes unnoticed.
- A daemon can outlive an upgrade. Commands warn on a version mismatch; attributed memory writes refuse a daemon
  without support rather than risk losing an exclusion or audit. Stop the old daemon and upgrade the desktop app too.

## Under the hood

### The CLI boundary: withClient

- `src/cli.ts` lazily imports one module per verb, routes the console through `src/stdio.ts#routeConsoleThroughStreams`
  and normalizes argv with `src/args.ts#normalizeArgv` ([AGENTS.md](../AGENTS.md) says why both exist). Why not
  upgrade citty to 0.2 and drop the shim? 0.2.2 strips `--no-*` tokens even as a string flag's value (an
  `--body-replace "--no-x"` saved an empty body), keeps the `=` of `-b=value` and colours usage on a pipe.
- `src/daemon.ts#withClient` is the one boundary for normal commands. `src/daemon.ts#claimOrAttach` either attaches
  to the verified daemon (`src/client.ts#createClient` sends `src/api.ts#INSTANCE_HEADER` on every request, so a
  different instance refuses it) or takes the lease and serves the same `src/server.ts#buildApp` in-process through
  `src/api.ts#createApi`, with no identity and no control routes. Store and server load only on that path.
- No offline fallback once a request is dispatched: it may already have committed. The offline lease lasts only while
  `run` runs: never prompt, run fzf or launch a program inside it; call withClient again afterwards.
- Outside it by design: `init`, `reset` and `restore` own the lease; `doctor` and restore's dry run read through
  `src/store.ts#readSnapshot` (readonly, non-creating, no migrate, no lease); `stop` is `src/daemon.ts#stopDaemon`.
  The desktop app never uses withClient: its main process starts or attaches to a daemon (`src/desktop/daemon.ts`).

### Ownership and daemon lifecycle

- `src/commands/serve.ts#hostDaemon` claims the lease, opens the Store with it, binds the socket (owner-only mode),
  and only then calls `src/daemon.ts#publishDaemonMetadata`, so metadata always names a ready listener. Shutdown
  closes the listener, removes its own metadata and socket, closes the Store and releases the lease last.
  `src/daemon.ts#ensureDaemon` starts a detached serve of this binary with `CORTEX_DB` pinned to the canonical path
  (logging to `src/paths.ts#runtimeDir`) and resolves once it publishes.
- The lease is `src/ownership.ts#tryAcquireOwnership`: an advisory flock (not a SQLite transaction) on
  `src/paths.ts#ownerLockPath`, never unlinked or replaced, reset included (a new inode would admit a second owner).
  flock is per open file description, so a second `Store.open` of one file in one process is busy: share the Store
  or pass its `owner` lease. `src/ownership.ts#canonicalDatabasePath` resolves every alias to one realpath and
  rejects hard links (each would get its own lock), dangling symlinks and `:memory:` (which needs no lease).
- Metadata (`src/paths.ts#daemonMetadataPath`) is written to a temp file and renamed, and removed only by the instance
  it names (`src/daemon.ts#removeDaemonMetadata`). Discovery attaches only when the identity in the endpoint's health
  answer matches the published one; a silent endpoint is stale. That answer's `version` is copied onto the attached
  identity, never into metadata, for `src/daemon.ts#daemonVersionWarning` and `cortex doctor`. An owner that has not published yet (a daemon
  starting, an offline command) is retried with backoff until a deadline.
- Only the lease holder recovers stale metadata and sockets (`src/daemon.ts#recoverStaleDaemonState`): every daemon
  holds the lease while it serves, so the holder knows none is alive (and Bun cannot bind over a stale socket).
  No pid read from metadata is ever signalled. Stop is an IPC-only control route (`src/api.ts#CONTROL_PATHS`) bound to
  the verified instance, then a wait for the lease. Control routes exist only when serve passes control to
  `src/server.ts#createRuntime`. There is no TCP listener, not even for tests: in-process route tests call
  `src/server.ts#buildApp` directly. `src/contracts.ts#Endpoint` is the socket only.

### Tables and migrations

- Canonical workstreams and knowledge use source tables, not tasks. `cortex schema --json` describes the interface;
  `src/workstreams.ts#WorkstreamMutation` carries actor attribution, not authentication. Quotes never grant approval.
  Creation IDs support crash recovery: persist intent, then reread after a lost response. Occupied IDs refuse without revealing rows.
  Normalized no-save returns the existing ID. Human draft edits retain kind and unknown scope without approval;
  acceptance requires known scope and keeps the ID and sources. Replacement guards both revisions and final applicability
  (a human replacement may fill an approved entry's unknown dimensions, never change a known one); approval clears stale conflicts.
  Human writing needs an explicit source; duplicates never adopt candidates; `src/store.ts#mutateWorkstream` commits atomically.
- `src/store.ts#readWorkstream` selects approved, applicable, unexpired orientation and exact-topic knowledge;
  disputed or expired findings become claim-free notices. It never searches legacy tasks or another workstream.
  Hints use `src/workstreams.ts#REVIEW_HINT_LIMITS`; only matching normalized text/subject, facet, kind, applicability, expiry and no new evidence yield no-save.
- Backups include history. `src/store.ts#restoreWorkstreamRows` refuses changed-ID collisions. Forget scrubs stored content, not old exports or deliveries.
- Source tables are exactly `src/backup.ts#TABLES`. The rest are private `_*` tables: database identity, resource
  revisions, mutation receipts, applied migration names, body-edit records, the derived memory index. Concurrency
  metadata lives there, never in source-table columns, so row selects stay clean, whole-row rebuilds keep working
  and the data-only backup never sees task concurrency metadata. Canonical knowledge revisions are source data.
- Additive schema is `CREATE ... IF NOT EXISTS` in `src/store.ts#migrate`, one transaction on every writable open, with
  no schema version number. Rebuilds are named, detected by DDL inspection in `src/store.ts#pendingMigrations` (fresh
  databases are seeded as applied) and run only by `src/store.ts#applyMigrations`, each behind a VACUUM INTO backup.
- `updates` is indexed by task (`idx_updates_task`, in `src/store.ts#migrate`): a task's update list, memory activity
  and the memory index's update log would otherwise scan every update for every task. A rebuild drops the index with
  the old table; the next writable open re-creates it.

### Live sync

- The stream is SSE (server-sent events: one long HTTP response the daemon keeps appending to); only the desktop app
  (through `src/desktop/bridge.ts`) and `cortex watch` subscribe. `src/events.ts#createEventPublisher` numbers events
  (`src/events.ts#EVENT_KINDS`) as epoch:seq cursors; a restarted daemon has a new epoch. Handlers publish only after
  the write commits, in the same synchronous turn, so a snapshot's cursor covers exactly the writes it can see. A
  failing subscriber is logged and skipped; a deduplicated replay publishes nothing.
- The stream subscribes before it sends its ready frame with the current cursor; the client snapshots after ready and
  applies only later events. There is no replay buffer: after every ready and every resync the client re-snapshots.
- Each connection's queue is bounded by `src/server.ts#DEFAULT_STREAM_LIMITS`; past a bound it is dropped for one
  resync frame, so a slow reader never grows memory. Heartbeats are sent only while idle, and their interval MUST stay
  below Bun.serve's default idle timeout, or Bun closes idle streams and every client sees spurious reconnects.
- `src/subscription.ts#subscribeChanges` is the client (Bun has no EventSource): it drops duplicate, stale and
  out-of-order frames, resyncs on a sequence gap, reconnects with backoff and treats long silence as a lost peer.

### Versioned writes and receipts

- Default writes (the CLI, plain API calls) are unguarded. A request with the `src/api.ts#PREFER_VERSIONED`
  preference gets versioned results and may send a guard (`src/contracts.ts#WriteGuard`): `expected` versions and/or
  a `mutationId`.
- Tasks carry a token per scope in `src/store.ts#TASK_SCOPES`, lanes and tags per `src/store.ts#CATALOG_SCOPES`.
  Tokens are opaque, random, equality-only and never deleted, so a reissued id or name never satisfies a stale guard.
  `expected` must name every scope the write changes; a mismatch writes nothing and raises `src/store.ts#ConflictError`
  with every current token, so a client can keep both versions.
- `src/store.ts#runIdempotent` checks a mutation id's receipt first: the same id and request replays the stored result
  and writes nothing; the same id with another request is refused. Receipts commit with the effects and are pruned
  after `src/store.ts#RECEIPT_RETENTION_MS` by `src/store.ts#pruneReceipts` on every open. A
  `src/api.ts#TransportError` on a non-GET is uncertain (the write may have committed): retry only with the same id
  (`src/api.ts#newMutationId`).
- Only a write that may be retried sends an id: a client that re-posts after an uncertain failure reuses the id it
  first sent. The desktop app's own writes send guards without ids, because it never retries them on its own. Why not
  drop receipts? A re-post by any client of the socket would post twice. Why not keep them forever? An unbounded
  table for replays that can only come within seconds.

### Module ownership

- Entry and plumbing: `src/cli.ts`, `src/args.ts`, `src/stdio.ts`, one citty verb per file in `src/commands/`, and
  `src/output.ts` (JSON on stdout; the JSON error code, not the exit code, tells errors apart).
- Client side: `src/daemon.ts` (discovery, withClient, ensureDaemon, stop), `src/client.ts` (the
  socket transport), `src/api.ts` (the typed client and its errors), `src/subscription.ts` (the SSE client).
- Daemon side: `src/server.ts` (the Hono app and SSE stream), `src/events.ts`, `src/store.ts` (schema, migrations,
  guards, receipts, memory index). Shared: `src/contracts.ts` (type-only wire types), `src/ownership.ts`,
  `src/paths.ts`.
- Elsewhere: `src/backup.ts`; `src/memory.ts` and `src/extensions/` in [memory](memory.md); `src/desktop/`, `src/ui/`
  and `src/lib/` in [desktop app](desktop.md); `src/skills.ts` and `src/extensions.ts` embed assets for `cortex agents install`.
- Agent adapters: `integrations/bb/cli.ts#createCortexRunner` runs and validates CLI calls, and
  `integrations/bb/watch.ts#registerCortexWatch` follows changes through CLI output. `src/extensions/pi.ts#shouldStepAside`
  checks whether bb already provides the tools. See [bb](bb.md#under-the-hood) and [memory](memory.md#the-pi-extension).

The [SVG](images/architecture.svg) is both the diagram and its editable source. When a connection changes, check
both the figure and [the big picture](#the-big-picture) against these boundaries. Preview the image at README width.

## Rules to keep

- All SQLite access goes through `src/store.ts#Store`. No test enforces it; the one exception today is
  `src/backup.ts#exportData`, which opens its own readonly connection. Do not copy it.
- Store SQL must run on SQLite 3.39, because Bun uses the system SQLite on macOS (3.43 on macOS 15): no
  `GROUP_CONCAT(... ORDER BY ...)` or other 3.44+ syntax. The Intel job in `.github/workflows/desktop.yml` runs the
  packaged app on macOS 15.
- Keep the historical migrations so old databases still upgrade: `test/integration/cli/migrate-summary-4096.test.ts`.
  Opening an old database adds the private tables and the `updates` index without touching its data:
  `test/unit/store.test.ts`.
- The lease file is never unlinked and the OS frees the lease when its holder dies: `test/unit/ownership.test.ts`,
  multi-process `test/integration/ownership.test.ts`.
- Metadata is published atomically, only once the listener is ready (`src/commands/serve.ts#hostDaemon`), and removed
  only by its own instance; only the lease holder recovers stale state; no pid from metadata is signalled; no
  fallback after a dispatched request; stop is instance-bound: `test/unit/daemon.test.ts`,
  `test/integration/ownership.test.ts`.
- No control routes without control; requests bind to the verified instance; the heartbeat stays under Bun's idle
  timeout; events publish only after commit, in commit order: `test/unit/server.test.ts`. A failing subscriber
  cannot fail a write: `test/unit/events.test.ts`.
- The CLI stays last-writer-wins and a stale guard on any scope writes nothing: `test/unit/store.test.ts`. A retried
  post with the same id lands once and an idle stream outlives Bun's idle timeout, over the desktop's socket transport
  against a real daemon: `test/integration/desktop/stream-and-retry.test.ts`. Backups never contain private metadata:
  `test/unit/backup.test.ts`.
- `src/contracts.ts` is type-only: `test/unit/contracts.test.ts`. `src/api.ts` imports only contract types and no
  runtime globals: `test/unit/api.test.ts`. Output past a pipe buffer: `test/integration/cli/large-output.test.ts`.
- Unit tests never use the integration helpers or spawn the binary, and no test touches the real config dir:
  `test/unit/_layout.test.ts`, `test/integration/isolation.test.ts`.
- Canonical knowledge and CLI: `test/unit/workstreams.test.ts`, `test/unit/workstreams-api.test.ts`, `test/integration/cli/workstreams.test.ts`.
- Memory: `test/unit/store-memory.test.ts`,
  `test/unit/extensions-pi.test.ts`, `test/unit/memory-eval.test.ts`. Docs: `scripts/check-docs.ts`.
