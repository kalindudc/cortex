<p align="center">
  <img src="integrations/desktop/build/icon.png" alt="The cortex icon" width="112">
</p>

<h1 align="center">cortex</h1>

<p align="center">Local, durable memory for your coding agents.</p>

Say an agent verifies that a failed write leaves the cache intact. It records the result on a Cortex task, with
an update credited to its session. Next week you ask a new agent to continue the cache work. If the request
qualifies, bb or standalone pi can offer a matching task. The agent can also recall it by ID, check which sources
may have changed, and read the decision before touching the code.

![From save to reuse: the task holds the note and its update history, eligible tasks can turn up in a lookup, and recall by ID loads the note with a freshness check.](docs/images/memory-flow.svg)

You curate the memory in the same place you track the work. Keep the task body current, leave the history in
attributed updates, and decide which tasks Cortex can suggest. Read and edit tasks in the desktop app, where
only a move into blocked raises a notification. [Follow the memory path](docs/architecture.md#how-a-note-reaches-the-next-session).

![The desktop app: the task list by lane, an agent's plan with its diagram, and the agents that worked on it](docs/images/tasks.png)

The command line and background daemon ship in one binary. The desktop app is its own program, which you can
open with plain `cortex`. Agents can use the CLI on its own, or use the integrations for bb and standalone pi.

## Install

On macOS or Linux:

```bash
curl -fsSL https://github.com/kalindudc/cortex/releases/latest/download/install.sh | sh
cortex init            # create your database
cortex agents install  # teach your agents: skills, plus pi and bb support if you use them
```

Then run `cortex` to open the app. The script installs the `cortex` CLI into `~/.local/bin` and the desktop app of the
same version: into `/Applications` on macOS, with apt on Debian and Ubuntu, and as an AppImage in `~/Applications`
elsewhere. It checks every file against the release's checksums first. Set `CORTEX_VERSION` for another version,
`CORTEX_BIN_DIR` for another folder, `CORTEX_NO_APP=1` for the CLI alone or `CORTEX_NO_CLI=1` for the app alone. Run it
again to upgrade; it also restarts the cortex daemon on the new version.

With Homebrew, on macOS or Linux, tap first (Homebrew installs only from taps you have added) and use the full name,
because Homebrew's own `cortex` is an unrelated project:

```bash
brew tap kalindudc/tap
brew install kalindudc/tap/cortex
curl -fsSL https://github.com/kalindudc/cortex/releases/latest/download/install.sh | CORTEX_NO_CLI=1 sh  # the app
```

To upgrade, run `brew upgrade kalindudc/tap/cortex`, then the app line again; it also restarts the daemon (without
the app, run `cortex stop`). Every package is also on the
[releases page](https://github.com/kalindudc/cortex/releases), for example a deb for
`sudo apt install ./Cortex-<version>-linux-amd64.deb`. The macOS app is not signed by Apple yet, so a dmg downloaded
in a browser opens only after Open Anyway in System Settings, under Privacy & Security.

## Quick start

```bash
cortex add "Cache invalidation" -b "Decision: invalidate the cache only after a successful write."
# Replace 1 with the task ID printed above.
cortex update 1 -m "Verified that failed writes leave the cache intact" --as agent-1a2b3c4d
cortex memory search "cache invalidation"
cortex memory show 1
```

With recall enabled in bb or standalone pi, ask a later session to continue the cache invalidation work, or ask
it to load the task with `cortex_recall` and its `@id`. An ID load works even if you kept the note out of suggestions.
Run `cortex` to see the task and its history in the desktop app.

<p align="center">
  <img src="docs/images/activity.png" alt="A task's Activity: every update its agents posted, beside the Inbox of status changes" width="49%">
  <img src="docs/images/split.png" alt="Split view: a task's Markdown in the editor beside its rendered preview and outline" width="49%">
</p>
<p align="center"><sub>Left: everything the agents posted on a task, and the Inbox of status changes. Right: a task's
Markdown beside its preview.</sub></p>

## How it fits together

The CLI uses the running daemon over a private Unix socket. Without a daemon, it runs the same request handlers
itself. The desktop app uses the daemon for live updates. Either way, your tasks stay in a local SQLite database.
Cortex opens no network port and needs no account.

![Cortex architecture: the agent integrations use the CLI, the desktop renderer goes through its main process, and either the daemon or an offline command owns the database.](docs/images/architecture.svg)

[Trace each path in the architecture guide](docs/architecture.md#the-big-picture), including how the desktop
receives updates and what happens if two agents edit the same task.

## Learn more

- [Use the desktop app](docs/desktop.md) to read, edit and triage tasks.
- [Help agents pick up where you left off](docs/memory.md) with task memory.
- [Use Cortex in bb](docs/bb.md) to see tasks beside your conversations and share a brief across threads.
- Run `cortex --help` for commands, `cortex schema` for the agent interface, or `cortex doctor` for a health check.

## Development

You need Node.js and pnpm; Bun comes in as a dev dependency. After `pnpm install --frozen-lockfile`,
`pnpm run desktop:dev` and `pnpm run dev -- <command>` run cortex from source on a sandbox in `tmp/dev/`, so
unreleased code never touches your real data. `pnpm run desktop:dist` packages the desktop app, and `pnpm run deploy`
installs your build into `~/bin` (keep it on your PATH) through the same install script users run. [AGENTS.md](AGENTS.md) has the commands, tests, conventions and the
checks to run before a PR.
