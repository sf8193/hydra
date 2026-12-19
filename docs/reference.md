# Reference

The commands are in `hydra --help` and every `hydra.toml` key is commented in [`hydra.example.toml`](../hydra.example.toml). This page is what those two do not say.

## CLI

All operations go through the `hydra` CLI (`bun cli/hydra.ts`, or an alias to `hydra`).

```bash
hydra install|uninstall|preflight <platform>   # launchd or systemd user watchdog; preflight verifies the deployment
hydra up|down|restart <platform>               # daemon + byte; restart restarts the daemon only
hydra spawn|list|status|kill|peek|health ...  # sessions and diagnostics; `kill --destroy` also deletes its thread
hydra progress <platform>                      # a session's script sets that session's own progress on the Home board (JSON on stdin); see below
hydra worktrees                                # each session's worktrees and whether a kill would remove them: `safe`, or why it is kept
```

**`hydra progress <platform>`** is for a script a session runs (its own ledger, a merge helper): the script pushes the session's progress after each write, with no model step, so the Home board never lags what the script just did. It reads one progress object on stdin, the same one `set_progress` takes (`in_flight`, `next`, `needs_you`, and optionally an `overview` with each item's `move_url`):

```bash
echo '{"in_flight":"merged","next":"restart the daemon","needs_you":[]}' | hydra progress discord
```

It acts only for the session whose shell runs it: it presents the `HYDRA_SESSION_ID` and `HYDRA_SESSION_TOKEN` the session's environment holds (a script the session runs inherits both), and the daemon refuses an id that is not the token's session. There is no flag to name another session, and `main` and the operator's own shell are refused. It writes through the same single writer as `set_progress`: nothing is posted, no message waiting for a reply is answered, a bad or `null` progress is refused with the reason and the old one stays, and the result is in `sessions.json` before the command returns, so a daemon restart keeps it. A restricted or write-confined session cannot reach the daemon socket and so cannot use it (it has `set_progress`). Exit codes: 0 set (an overview cut or with links dropped is stored, and stdout says so); 1 refused, with the reason on stderr, which includes an overview refused whole (a missing key, move or holder, a `name` or `label` over its bound): the rest of the progress is stored, stderr's second line lists what, and the board keeps its last overview, so a script checks the exit code, not only that the call ran; 75 the daemon did not answer (not confirmed: it may or may not have been applied; progress is last-write-wins, so the script's next write is the retry) ([exit-codes.md](exit-codes.md)).

The watchdog runs every 120 s. It restarts the daemon when its tmux session is gone, its heartbeat is over 300 s stale, or it spins at 90% of a core for two ticks. The third restart within an hour DMs you, unless they come during a freeze you were already told of. Before it kills a frozen or spinning daemon it saves `sample` and `lsof` of it to `freezes/` in the state dir (the newest 10) and logs the main thread's innermost frames with the boot step that daemon recorded (`boot-step.json`; a step written by an earlier daemon is not shown). The daemon is found from `daemon.pid`, or, for one that froze before writing it, as the `bun` process under its tmux session; its first step, `loading modules`, is written before the rest of its modules load. A heartbeat older than the daemon's tmux session is the previous daemon's, so a daemon still booting gets the same grace as one that has never beaten. While the platform's API does not answer (the host does not resolve, the connection fails or times out; an HTTP error such as a 429 or 5xx is an answer), a daemon without a fresh heartbeat is held: no daemon could connect to beat. The hold is logged once, and after 30 minutes the watchdog restarts it anyway, in case the check is what is wrong. A build that does not compile is never restarted, so nothing is taken or sent for it. A frozen daemon can post nothing, so the watchdog DMs you itself through the platform's web API: once per freeze, with the step and frames (an idle event loop innermost is said as "stopped beating": the daemon runs, but its connection is stuck), and once more when the heartbeat is fresh again. A DM that cannot be sent is tried again at the next restarts, up to three. After three restarts in a row whose daemon never beat (a daemon that was gone, rather than frozen, starts the count again), it waits 8, then 16, then 30 minutes between restarts instead of restarting into the same freeze every tick. A stuck `open` shows in the stack but not in `lsof`, which lists only files already open. The daemon's vitals tick (every minute) also alerts on host overload and memory pressure; thresholds are `[vitals]` in `hydra.toml`, and the daemon log's vitals header shows the readings.

## Configuration

Four homes, each for one kind of fact:

| Where | Holds | Who writes it |
|---|---|---|
| `<state dir>/.env` | how the daemon runs: `SPAWN_CWD`, `HYDRA_MODEL`, bot tokens. Hydra removes every token it holds from the environment of the sessions it starts, but the file stays readable by any session not confined away from it, and a name only the daemon's own shell exports is not covered | you |
| `<state dir>/hydra.toml` | whom it serves: operator, people, connectors, specialists, schedules, rules. Re-read within a second of a change | you |
| `<state dir>/` state files (`sessions.json`, `threads.json`, …) | what it remembers | hydra only |
| a specialist's `workdir` | what the agent knows: its `CLAUDE.md`, skills and files | you and the agent |

The state dir is `~/.claude/channels/<platform>/` by default. To start from an old install (`access.json`, `specialists.json`, `slack-watch.json`), stop the daemon and run `hydra migrate <platform>` (`--dry-run` first). It keeps every file it changes as `*.migrated`. A daemon refuses to start while `hydra.toml` sits beside old state it replaces, and says why.

- **Bot tokens** are set in `.env`: `DISCORD_BOT_TOKEN`, or `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`.
- **Access control:** [ACCESS.md](../ACCESS.md). The `operator` is the one person who runs commands.
- **Main's model:** `[main] model` is the model main starts with (a Claude alias or full ID). It applies at main's next start (`hydra down`, then `up`).
- **Claude skills for agy:** `[agy] link_claude = true` links your Claude skills and `CLAUDE.md` into `~/.gemini` and copies your Claude MCP servers into agy's `mcp_config.json` at each agy launch ([agy.md](agy.md)). Off, it links and copies nothing, and an agy launch removes the links and servers in its ledgers that are still exactly its own, including identical ones you made yourself that it recorded while on.
- **Destroying an ended session's thread:** `[threads] allow_destroy = true` lets `hydra kill <name or thread id> --destroy` delete the thread of a session that has ended. It never deletes a channel, a DM, a specialist's home thread or a thread a live session is in.
- **Adding from another repo:** `hydra config add <fragment.toml>` appends the `[specialists.*]` and `[schedules.*]` tables and the `[[rules]]` of a fragment (`--dry-run` prints them). A table already there is left alone, a differing one is refused, and nothing is written unless the result loads.
- **A change a session proposes:** `hydra config propose --why "<reason>" <file | ->` takes the whole hydra.toml as it should be after the change. Hydra loads it as a reload would, and sends each operator address a DM with who proposed it (the session its token proves, or "unverified: no session token"), the reason, what the change means (the loaded config before against after: every change to the operator, people's addresses and roles, places and access, rules and their order, Slack apps' tokens and routers, Discord's bot token, GitHub repos, the guard, MCP servers, a specialist's confinement, reach, workdir, kickoff and files, the ids it takes over (`renamed_from`), its `sessions`, `home_place` and `speaks_as`, a new specialist with its access, and schedules' targets, messages and checks is marked ⚠️ and named, each field of a new specialist, schedule or app by the same classes; a list by the members it adds and removes, a long string around where it changes, and anything too long to show whole marked ⚠️ as cut; a kickoff file by its path and size and an env file by its path and line count (only when it is a regular file of at most 64 KB), never a byte of their contents; any field it doesn't class is ⚠️ too, as is any loader warning the change adds), its own diff of the file as it is now against the proposed one, and **Approve** / **Reject** buttons. Only a click from an operator address, on a message not edited since hydra posted it (a gateway that cannot tell refuses), applies it: the clicker's id comes from the platform's own button event, which no bot or session can send, so a message saying who it is counts for nothing. Approve backs up the file as `hydra.toml.bak-<time>-<id>`, writes exactly the proposed file, and reloads, but only if hydra.toml is still what the diff was taken from; otherwise nothing is written. The message keeps its diff with the outcome under it, the proposing session's thread is told the outcome (queued if the session is starting; one that has ended is not revived for it), and each proposal and decision is a line in `config-changes.jsonl` in the state dir. A proposal expires after 24 h; at most 10 wait at once, and 3 from one proposer (every caller with no session token counts as one); one whose diff doesn't fit a single message is refused, so the operator always sees all of it. Proposals live in the daemon's memory, so a restart drops them. **The bound:** this is an audited, approved path, not a guard. A write-confined or restricted session cannot reach the daemon socket, so it cannot propose; the callers that can (your shell, sessions that are not confined) run as your OS user and could edit the file directly.
- **Two platforms at once:** `hydra install` and `hydra up` each platform; each gets its own daemon, state dir and watchdog.
- **Specialists:** [specialists.md](specialists.md).

### Voice dictation

The daemon transcribes inbound audio attachments (Discord voice notes, Slack clips) with a self-hosted sidecar (`transcribe-server/`), so audio never leaves your machine, and merges the text into the message as `[voice transcript] …`. Try it with no model: `./start-transcribe.sh mock`. For real transcription run `./transcribe-server/setup.sh` once (needs ffmpeg); the sidecar then starts with the daemon. Without a reachable sidecar, audio passes through. `HYDRA_TRANSCRIBE_AUTOSTART=0` and `HYDRA_TRANSCRIBE_ENABLED=0` turn parts off. Details: [`transcribe-server/README.md`](../transcribe-server/README.md).

## Tools

The MCP tools a session has: `reply` (`chat_id` + `text`; `reply_to`, `files` up to 10 × 25 MB; long text is chunked), `react`, `edit_message`, `delete_message`, `pin_message` and `unpin_message` (a message the bot sent, Discord only), `fetch_messages` (up to 100), `download_attachment`, `create_thread`, and `spawn_session`, `list_sessions` (each live session carries the `emoji` it wears in its thread title) and `kill_session` for a thread owner (`kill_session` ends only sessions it spawned; main may end any; `destroy: true` also deletes the thread; an ended session's id is refused unless you were its parent and are the parent of what now runs in its thread, and a destroy needs the live id), `adopt_worktree` (`path`; the hydra mod calls it after each `git worktree add` the session runs, see Worktrees below), and `report_github_post` (`since`, `done`, `urls`, `pr_numbers`, `unlinked`; the hydra mod calls it as each tool call that posts a comment or review on GitHub starts and ends, so the session's own PR watch does not deliver what it posted back to it). Restricted specialists have a smaller set ([specialists.md](specialists.md)).

## Sessions

Every chat command, by goal: [commands.md](commands.md).

| Command | Action |
|---|---|
| `spawn: <topic>` | New session with a thread |
| `kill: <name>` / `kill +d` | Kill a session by name / kill this thread's session and delete the thread |
| `/sessions` | List active sessions |
| `listen` / `unlisten` | In a session thread. `listen`: untagged messages reach the session. `unlisten`: only tags, replies to the bot, or messages that start with the session's name. A sender other than you still needs a tag where `mention = true`. Not the same as `listen` in hydra.toml, which sets the default for new threads |
| `pause` / `unpause` | Mark a session paused. Messages still arrive; only `keys:` (keystrokes sent to the session) is blocked |
| Ask main to bind a session here | The session also hears this thread, from its own home thread ([ACCESS.md](../ACCESS.md#binding-a-session-to-a-thread)) |
| `watch [pr-url]` | Watch a PR (polled every 3 minutes); review feedback and CI failures arrive in the thread, and `+green` also posts when CI passes. A comment or review the thread's own session posted (through `gh` or a GitHub MCP tool, seen by the hydra mod in Claude sessions) is not delivered back to it; one another session posts, or the operator writes by hand, is. A review that printed no link to itself (`gh pr review`, a GitHub MCP review tool) is judged by time instead: what the account wrote on that PR in the call's last minute is taken as the session's, so another post in that minute is not delivered, and the review itself is delivered back if a longer command ran on after it. While a posting call runs, the watch of each PR it names (each the session watches, if it names none) holds that PR's feedback to the next poll. A PR link in a session's reply watches that PR for the session when it is open and nothing watches it yet, and says so in the thread once (`_Auto-watching_`); a link to a PR already watched, merged or closed posts nothing. A merged or closed PR is not watched at all: `watch` and `watch_pr` refuse it too. A watch started by a link moves, with its pin and CI lines, to whoever next asks for it with `watch` or `watch_pr` (a `watch` in a thread with no session sends it to main); a watch someone asked for stays where it is. `unwatch <pr-url>` stops, `watches` lists |
| `help` | All commands |

Sessions get names (otter, pixel, maple…), run in their own tmux sessions, and survive daemon restarts.

- **Worktrees:** a worktree hydra made (`spawn` with a repo) is removed at kill, with its branch, unless it holds work at risk. A worktree the session made itself with `git worktree add` is recorded against it (the hydra mod reports each folder that did not exist before the command; the daemon checks with git that it is a linked worktree on a branch). A kill removes each one that is clean, fully pushed, not named by another live session and not the working directory of any process (it waits about 2 s for a process still exiting), and never deletes its branch; the rest stay and the thread is told which and why. A handoff, resume or respawn keeps them. `hydra worktrees` shows what a kill would do for each, as of now: it does not wait for a process that is still exiting.
- **Revive keeps the spawner:** a session revived after it died or after a daemon restart keeps its spawner, so the spawner can still `kill_session` it.
- **Idle reaping:** an ephemeral session (`hydra spawn --ephemeral`, every `jobs.toml` spawn) is nudged after 30 minutes with no one posting and ended 5 minutes later. `HYDRA_IDLE_REAP_DAYS=<days>` in `.env` does the same for every other spawned session, except specialists' and protocol runs'; it is off by default. Only that idle reap keeps the record and worktree, so `resume` in its thread continues it; an ephemeral session's worktree is destroyed.
- **Usage alerts:** account-wide Claude rate-limit alerts go to the default channel (5-hour window at 80% and 95%, weekly at 80%, 90% and 95%, once per threshold).
- **Startup delivery:** a message pushed to a Claude session in its first two minutes is pushed again once if no turn starts on it within a minute; if none starts after that, the thread gets a "delivery unconfirmed" notice naming the senders, never the content.
- **Session environment:** each session has `HYDRA_SESSION_ID`, `HYDRA_SESSION_NAME`, `HYDRA_THREAD_ID` and `HYDRA_SESSION_TYPE`, so a hook can find its thread without calling the daemon.
- **More:** [schedules](schedules.md), [handoff](handoff.md), [forking](forking.md), [Google models (`spawn neon:`)](agy.md), [Slack connector](slack-connector.md).

### Exit codes and result words

Exit codes of `hydra` commands and the result words `hydra deliver` prints: [exit-codes.md](exit-codes.md).

## Troubleshooting

Symptoms first, for both platforms; Slack-only symptoms are in [slack.md](slack.md#troubleshooting). A first-machine checklist is in [ONBOARDING_TIPS.md](ONBOARDING_TIPS.md).

- **Bot is online but `spawn:` does nothing.** Commands fire only for the `operator` in `hydra.toml`. Run `hydra migrate <platform> --operator <your user id>`, or check `operator` and that person's `addresses`. The daemon logs `command-shaped message from non-allowlisted sender …`.
- **A session hangs on a theme picker, login or "trust this folder" screen.** The byte uses `$CLAUDE_CONFIG_DIR/.claude.json` (not `~/.claude.json`), and a fresh config dir hits first-run gates. Complete them once with `tmux attach -t <platform>-byte`; `hydra preflight` flags it.
- **Bot connects but never sees messages (Discord).** Enable **Message Content Intent** (Developer Portal → Bot → Privileged Gateway Intents).
- **A session's bridge never connects.** Claude Code keeps `mcp-needs-auth-cache.json` and skips a server it lists for about 15 minutes. The daemon clears the bridge's entry before each launch; for the byte, delete the key by hand and restart.
- **Byte dies at once, or spawns fail.** Check `SPAWN_CWD` is an existing directory; read `~/hydra-<platform>-byte.log` and `~/hydra-<platform>-daemon.log`.
- **`usage` shows `?` or disagrees with your statusline.** The daemon reads context from the session's transcript, and falls back to the `hydra: ctx: N%` footer that hydra's mod prints. `?` means neither was available. A statusline that rescales reads higher.
- **`hydra config check` says `unknown key` for a key the docs list** (such as `[gateways.slack]` or `[places."slack:…"]`). Your hydra is older than the docs or the file. Run `git pull`, `bun install` and `hydra migrate <platform>`, then check again.
- **A specialist warns "nobody can reach it" after you remove a router.** The router was its only way in. Delete it, or name it in a `[[rules]]` entry, a schedule or another specialist's `sends_to`.
- **Verify inbound end to end:** `grep -E "main bridge connected|running tmux new-session" ~/hydra-<platform>-daemon.log`

Logs: `~/hydra-<platform>-daemon.log` and `~/hydra-<platform>-byte.log`. The code is laid out by tier in [concepts.md](concepts.md).
