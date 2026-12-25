# Chat commands, by goal

What you type in chat, grouped by what you want done. Only the operator's commands run. `help` in chat prints the exact syntax; this page says when to use each one.

"Main" is the session that hears your DMs and channel tags; a "session thread" is the thread a spawned session lives in.

## Start work

| You want to | Type | Where |
|---|---|---|
| A new session on a topic | `spawn: <topic>` | DM or a channel |
| The same, on another model | `spawn <model>: <topic>` (`spawn sonnet: …`, `spawn codex: …`) | DM or a channel |
| A session in its own git worktree | `spawn-wt: <repo> <topic>` | DM or a channel |
| A session from a saved prompt | `<template>: <topic>` (`fix:`, `investigate:`); `templates` lists them, and `templates.local.json` beside `templates.json` in the hydra checkout adds your own | DM or a channel |
| A copy of this session to try a side path | `fork` or `fork: <focus>`; `fork-e` makes one that ends after 30 quiet minutes (warned 5 minutes before) or when it posts `[done]`; `forks` lists them | session thread |
| A session to follow a thread you are in | ask main: "bind otter to this thread" ([ACCESS.md](../ACCESS.md#binding-a-session-to-a-thread)) | that thread |

## Steer a running session

| You want to | Type |
|---|---|
| Stop it and say something new | `! <message>` |
| Type into its terminal (a slash command, a menu choice) | `keys <text>` |
| Answer a tool-permission prompt | press **Allow** or **Deny** on the prompt, or type `allow` / `deny` in the session's thread (answers its newest prompt). Main's prompts come to your DM |
| Approve or reject a plan, after hydra posts that it is waiting for plan approval | `approve` / `reject` |
| Make it hear only messages that tag the bot, start with its name or reply to it; or every message again | `unlisten` / `listen` |
| Mark it paused (messages still arrive; `keys` is blocked; refused while a build or review runs) | `pause` / `unpause` |
| See its screen | `peek` (or `peek <name>`, or `tmux attach -t <name>` in a terminal) |
| See its context use | `usage` |
| Give it a fresh context that keeps its work | `handoff` or `handoff <model>: <note>` ([handoff.md](handoff.md)) |
| Get PR review comments and CI failures in its thread | `watch` (finds the PR) or `watch <pr-url>`; `+green` also says when CI passes; `unwatch <pr-url>`, `watches` |

## Take over a session another session started

A session that spawns another owns it: it can kill it and peek at it, it hears when the child ends, and (when it started it with `spawn_session`, not `hydra spawn`, which owes no report) it is owed a report after every turn the child ends, and the child hangs under it on /sessions. When you drive that child yourself, the report and the tree are noise. **Disown** it:

| You want to | Type |
|---|---|
| Make a session answer to you alone | `hydra disown <name>` in a terminal (from main, ask it: it calls `disown_session`, which it may for any session; a spawner calls it for its own child only when you ask) |

Its spawner then loses all of that at once, and its thread says so. It lasts through a handoff, a revive and a recovery. Nothing is killed and the session is not woken: its next send to its parent says it has none. After it ends, its spawner can no longer spawn into or destroy its thread; you and main still can. Only its spawner, main or you may disown it, never the session itself.

## Relaunch a session to load hydra's new tools

A Claude session keeps the tool schemas it loaded: after a hydra restart that changes `reply` or `set_progress` (a new field such as `act` or `phase`), a running session still writes to the old ones, even after a ToolSearch. **Relaunch** it: hydra ends it and starts it again in its thread by resume, so it loads the tools afresh and keeps its conversation, worktree and thread.

| You want to | Type |
|---|---|
| Reload one session's tools | `hydra relaunch <name>` in a terminal |

A session in a turn or owing a reply is not cut off: it is relaunched at its next quiet moment (checked once a minute), and the command says so. From inside a session, `hydra relaunch` answers to the gates of a kill: only a session it spawned. Its parent hears `killed by hydra`, with the reason.

You rarely need it by hand. When the daemon boots serving other tool definitions than its last boot (their hash is in the state dir, `tools-served.json`), it relaunches nothing then: it marks every live Claude session due. Messages go to the running session as always. A due session is relaunched once it has finished a turn since the boot and then been idle 3 minutes (checked once a minute), so a session nobody uses is never touched:

- **Silent.** Nothing is posted in its thread, its title stays, its parent hears nothing, and the session is not told it restarted. Its new `session_id` comes on the next message it gets. The daemon log has one line.
- **Not while it holds something.** A session working, blocked, running background work, owing a reply, in a protocol run, with messages queued, mid-handoff, near the end of its phase budget, refused by the delivery gate, being killed, or with a `/loop` wakeup pending or due in the last 2 minutes (a relaunch loses that wakeup) stays due. This is checked again right before the session is stopped.
- **A session in an endless `/loop`** always has a wakeup pending, so it keeps its old tools until the loop ends, or until you run `hydra relaunch <name>`.
- **A message during the relaunch** waits and lands on the new launch, whether a person sent it (in the session's thread or in a chat it hears through `bind_session`), a session sent it, it is a reaction, or `hydra deliver` sent it. A message sent to the old session just before the relaunch goes to the new launch too. After 3 minutes, a message still waiting is refused: it says it was not delivered and to send it again.
- **A failed relaunch** is said in the thread (⚠️, the thread marked crashed) and to the parent, with how many messages sent to it meanwhile were not delivered, and a message that waited is refused with why. `resume` in the thread brings the session back. A new launch that started but never connected to hydra is said the same way, with the messages still waiting for it; give it a few minutes before `resume`, which until then only answers that it is still starting up.
- **A restart** keeps the marks (in `tools-served.json`), and each waits for a turn after it. A boot with no stored hash (the first of a build that keeps it) cannot tell what its sessions loaded, so it marks them all.

A relaunch keeps the session's crons, its phase budget's time left, and an ephemeral session's idle limit (its own or the default). A one-shot cron whose time passes while the session is down is dropped, not run late; a relaunch is down for seconds.

## Two agents on one task

Each runs in the session's thread; `kill build`, `kill review`, `kill spike` or `kill delegate` stops it.

| You want to | Type |
|---|---|
| Build something, with a reviewer checking each round | `build [N] [model:] <task>` |
| An adversarial review of work already done | `review [N] [model:] [+modifiers] [topic]`; `help` lists the modifiers |
| The session to plan steps, hand each to a builder, check and commit it | `delegate [N] [model:] <task>`. `delegate!` is the quick form: one builder does the whole task and the session approves or sends it back, with no steps, reviewer or commits |
| One deep investigation that ends in a report | `spike <topic>` |

## End or recover

| You want to | Type |
|---|---|
| End a session | `kill` in its thread, or `kill session: <name>` anywhere |
| End it and delete the thread (Discord only) | `kill +d` |
| Reconnect a session whose process died, with its full context | `resume` |
| Start fresh in the same thread, reading the thread first, once the session is dead or killed | `respawn` |
| Revive the sessions a crash or restart left dead | `recover` (or `recover <name>`, `recover idle`) |

## A restart while a review runs

A review is saved to the state dir (`runs/`) as it takes each step. When the daemon boots it takes each one up: the reviewer's session, which keeps running through a restart, rejoins its run and still holds the turn, and the owner gets `advance` back after the verdict. If the reviewer's session is gone it is resumed from its Claude session id, or the owner reviews alone (the review's own fallback). A run that cannot go on is ended in its thread, with what was lost and how to run it again (`review`).

`hydra restart <platform>` and `restart` in chat name any run in progress and stop; `--force` (`restart +force` in chat) restarts anyway. `hydra health` lists the runs in progress. A daemon older than this change does not report its runs and keeps no run file, so `hydra restart` there refuses while it holds any guest session (a reviewer is one), naming it: the restart onto this change would end it. A review that is in a file this hydra cannot read is ended in its thread the same way, never in silence.

## Look around

| You want to | Type |
|---|---|
| Running sessions | `list sessions` (or `/sessions`). On Discord both give one answer: the Home board's sessions layout (the tree, the idle line, Recent), posted in the channel when typed and shown to you alone as the slash command. On Slack a typed `list sessions` is still the text list; it follows in its own change |
| Ended sessions | `history` |
| Everything on one page | the Slack app's Home tab, or `/action_items` (what waits on whom; add `who:<holder>` for everything `you`, `me`, or one person/team owes in full, with `scope: all` inside a thread for every session) and `/sessions` (every session) on Discord |
| What sessions are waiting on you to decide | `decisions`, when `[decisions] enabled = true` ([decisions.md](decisions.md)) |
| Daemon health | `health`; `reconnect` re-opens the chat connection; `restart` restarts the daemon, and refuses while a review or build is running; `restart +force` restarts anyway (the run is picked up again on boot) |
| Renew the Claude login for every session, after hydra posts a login alert | `login` in main |

## Reactions

| Reaction | On | Does |
|---|---|---|
| 👍 / 👎 | the bot's "Stranger danger" message | lets that person speak in that thread, or ignores them ([ACCESS.md](../ACCESS.md#letting-one-person-into-one-thread)) |
| 🔪 | a message the bot posted | deletes it; on a session's first message, also ends that session |
