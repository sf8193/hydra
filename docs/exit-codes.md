# Exit codes and result words

One word means "try again later, nothing is wrong": **`deferred`**. A schedule's result, a guard's verdict, `hydra schedules run` and `hydra deliver` all use it. The codes differ by who is speaking. **75 is deferred for the scripts you write** (a guard, a schedule `check`). **`hydra deliver` reports its own codes, 2 to 8**, where 5 and 7 are deferred, and 75 (deferred) for a post into a Slack conversation that is not confirmed.

**A script you write, and what hydra does with its exit code**

| Script | Exit | Word | What hydra does |
|---|---|---|---|
| `[guard]` | 0 | `deliver` | Delivers. Printed `{"target": ...}` redirects. |
| | 10 | `drop` | Never delivered; counted, not alerted. |
| | 75 | `deferred` | Stays owed, up to `owed_max`; the next catch-up pass offers it again. |
| | anything else, a timeout, over 4 KB, will not start | `open` | Delivers anyway and logs why. |
| schedule `check` | 0 with output | `done` | The output becomes the message. |
| | 0, empty | `nothing` | Nothing is sent. |
| | 75 | `deferred` | No attempt, no slot used, output dropped. |
| | anything else, will not start | `failed` | Backs off; alerts after the threshold. |
| `hooks/pre-handoff` | 0 | `pass` | The handoff goes ahead. |
| | 126, 127, a signal, over 15 s, will not start | `fail-open` | The handoff goes ahead. |
| | anything else | `refused` | The handoff stops, with the hook's last 1500 characters. |

**What `hydra deliver` tells you** (`--json` adds `result`; text mode ends the `error:` line with `[deferred]` for deferred only)

| Exit | `result` | Meaning |
|---|---|---|
| 0 | `done` | Delivered or queued. |
| 1 | `failed` | Bad request, or a delivery the daemon rejected. To a Slack conversation: nothing was posted, or, with `--bind`, posted but not bound (the error says so, `data` has the link, and a retry with the same key binds). With `--at`: nothing was scheduled, or the key's post was cancelled, expired or failed and will not post; from a daemon that predates held posts, `unknown command: held`, and nothing was posted. |
| 2 | `done` | Already delivered with this key. To a Slack conversation: found in its thread by its key, nothing posted again; `data` has the link, as on 0. With `--at`: the key is held already, waiting or posted; `data.held` is the held post, and nothing was asked of Slack (a cancelled, expired or failed one is 1: it will not post). |
| 3 | `failed` | Gone or refused: a dead thread, a withdrawn sender, a message too large. |
| 4 | `failed` | Running, but its bridge is not connected (or `main` is not), and it is not a start held by a dialog (that is 5, `stuck:`) and its host answered (a host that does not answer is 5, unreachable). |
| 5 | `deferred` | Booting, unreachable (its host does not answer, such as a hung tmux: the session waits for it, and is not orphaned or dead), busy (a session the engine refused a message as transient, such as a codex turn that will not take a steer), or a per-conversation specialist at `max_sessions`. A session stuck on a dialog (`stuck: <kind>`), connected or still starting, is `failed`, with or without `--queue`: waiting does not clear it; a person answering it does. |
| 6 | `failed` | Starting failed or is backing off, the session died during delivery, or the outcome is unknown. |
| 7 | `deferred` | A delivery with this key is still in flight. |
| 8 | `failed` | No such specialist, or a target with no kind. |
| 75 | `deferred` | With `--at` or `--cancel`: Slack gave no clear answer, or an earlier one is still settling, or Slack's scheduled messages could not be read; a retry with the same key (or the cancel again) finds what Slack did. To a Slack conversation: not confirmed. An unknown outcome like 6, but deferred, unlike 6 (`failed`): the key is in the thread, so a retry with it finds the post or posts once. Slack may have posted it; a retry with the same key finds it once Slack has it (wait a minute to be sure). Nothing was bound. Also when the request reached the daemon and no answer came. |
| none | no word | The daemon does not answer: exit 1 with `fatal: ...`, and no JSON. `hydra jobs` treats it as deferred. |

With `--json`, a refusal's `data` carries its flags: `permanent` (it can never be delivered, such as a message too large: drop it, never retry), `wait` (exit 5: a per-conversation specialist has no place for this conversation yet) and `malformed` (exit 8: hydra cannot read the target).

**Other commands**

| Command | Exit | Meaning |
|---|---|---|
| `hydra schedules run` | 0 | `done` or `nothing`. |
| | 1 | `failed`; also superseded, no daemon, or no answer in time. |
| | 75 | `deferred`, printed as `<name>: deferred: <reason>`. |
| | 130 | SIGINT (Ctrl-C), or a cancelled run that ended deferred. |
| `hydra progress <platform>` | 0 | The session's progress is set: nothing posted, kept in `sessions.json`. An overview cut to its bounds, or with a bad link or time dropped, is stored: stdout says what was cut. |
| | 1 | `error: ...`: not a session's shell, a token that is not the session's, `main`, a bad or `null` progress (the old one stays), an overview that is refused whole (`error: overview refused, the last one stays: <why>`, then `stored anyway: in_flight, next, ...`: the rest of the progress is stored and the board keeps its last overview; send the overview again corrected), a session kind that may not call `set_progress`, no daemon running for the platform, stdin over 256 KB, or a restricted or write-confined session (it cannot reach the socket; it has `set_progress`). |
| | 75 | `deferred`: the daemon did not answer (restarting, timed out). Not confirmed: it may or may not have been applied. Progress is last-write-wins, so the script's next write is the retry. |
| `hydra post` (deprecated: `hydra deliver --to slack:…`) | 0 | The message is in the thread: posted now, or found by its key (`reused`). With `--json`, `{"ts","permalink","reused"}`. |
| | 1 | `error: nothing was posted: ...`. With `--json`, no JSON. |
| | 75 | `error: not confirmed: ...` (the code scripts read as deferred). No clear answer came, from Slack or from the daemon, so the message may be in the thread now or later. A retry with the same key finds it once Slack has it: wait a minute to be sure (the daemon holds the next call with that key for 30 seconds itself). |
| every other `hydra` command | 0 / 1 | Success / `error: ...`. |
| the daemon at boot | 78 | `hydra.toml` was refused; `hydra health` shows why. |

`--json` (except on `hydra post`) exits 0 whenever the daemon answers, even when the command failed: read `ok` and `exitCode` in the JSON. If the daemon does not answer, it exits 1 with `fatal: ...` and no JSON (no word; `hydra jobs` treats that as deferred); `hydra post` and `hydra deliver` to a Slack conversation instead exit 75 (not confirmed) when the request reached the daemon, and 1 when it never did. Text mode exits with the code.
