# Configuration and capabilities

## User configuration

Installation leaves these settings and files unchanged:

| Owner | Configuration |
| --- | --- |
| Pi | `~/.pi/agent/settings.json`: provider, model, thinking level, interface, and package settings |
| Host (e.g., Omarchy) | Built-in Pi UI, theme, and web extensions |
| User or employer | `AGENTS.md`, approved tools, proxies, and browser profiles |
| Applications | Credentials, sessions, project trust, cookies, caches, and generated state |

`PI_CODING_AGENT_DIR` relocates Pi's agent files, not the installer's HOME-relative
package directory.

## Session tools

| Entry point | Purpose |
| --- | --- |
| `bg_start` | Start a shell command without stdin; return a terminal ID before execution completes. |
| `bg_status` / `bg_list` | Inspect one terminal, or with `wait: true` block until it settles; list running and settled terminals. |
| `bg_kill` | Request termination and report observed settlement or incomplete cleanup. |

### Structured background results

The `bg_*` tools keep their text replies and expose schema-defined
`structuredContent` to RPC clients and Codemode scripts. Terminal summaries include
`runtimeId`, `id`, title, command, working directory, observed status, and output
byte counts. Use `runtimeId` and `id` together across session restarts.

`bg_start` acknowledges launch, not completion. `bg_status` adds bounded stdout and
stderr tails, truncation flags, and full-log paths when capture is available.
`bg_list` omits log bodies. `bg_kill` distinguishes a stop request from observed
exit and includes a terminal summary while the record remains tracked.

Hosts decide how to display these results. Tracking work after launch requires
consuming lifecycle entries; structured results alone create neither task cards
nor session residency. Session shutdown requests cleanup of its jobs.
Run persistent services outside the agent session.

### Background wake policy

`PI_BACKGROUND_WAKE_POLICY` controls extension-initiated turns:

| Value | Behavior |
| --- | --- |
| `automatic` (default) | Idle completions can start a turn. |
| `host` | Messages can steer or follow up active work, but cannot start an idle run. Idle results wait in history for the next host turn. |

Use `PI_BACKGROUND_WAKE_POLICY=host pi --mode rpc` only when the caller
intentionally defers idle results or has verified its own completion-triggered
scheduling. Otherwise, retain `automatic`; running under a host or in RPC mode
does not establish a replacement idle wake. Each extension reads the policy at
runtime creation; invalid values fail initialization.

The policy covers terminal results. It does not control third-party extensions
or block explicit prompts. Terminal results
received during active work wait for delivery. Execution, submission, and
starting another turn are separate operations.

Host-controlled submissions append a `background-delivery` entry with
`event: "submission"`, `wakeRequested: false`, and `consumption: "unconfirmed"`.
This receipt records an attempt, not arrival in history, provider visibility, or
model consumption. The custom message carries the result. Pi's persistence
settings still apply; `--no-session` provides no disk durability.

Background terminals need no UI, but remain session-owned. One-shot clients can
exit and stop unfinished work. Keep the session alive until settlement. Wake
policy extends no resource lifetime.

### Cancellation and shutdown

`bg_kill` requests a stop; it does not prove execution stopped. Aborting a
`bg_status` wait ends only the wait.
Terminals retain observed exit codes or signals; process-group signalling does
not prove every descendant exited.

Shutdown and frontend restarts request cancellation and clean up owned resources.
Restoring history restores neither running work nor in-memory queues. Terminal
cleanup waits are bounded: incomplete cleanup reports affected IDs,
not successful cancellation. It does not erase observed outcomes. Lifecycle
entries distinguish `cleanup-incomplete` from `settled`; tool results expose stop
requests and incomplete cleanup separately. Abrupt termination can bypass hooks.

### Results and log retention

Execution, tracked results, and logs have separate lifetimes. Completed terminals
can leave the tracked list without deleting spill files. Shutdown removes the
session's temporary log directory. Background jobs have no age timeout.

`/ps` shows retained output tails. Reported log paths hold captured output while
available; capture limits or write failures can prevent complete logs.

## Interface command

| Entry point | Purpose |
| --- | --- |
| `/ps` | Inspect background terminals and their retained output; interactive sessions offer a picker. |

See the [development guide](development.md) for source checks and installed package validation.
