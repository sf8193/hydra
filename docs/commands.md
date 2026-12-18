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

## Look around

| You want to | Type |
|---|---|
| Running sessions | `list sessions` (or `/sessions`) |
| Ended sessions | `history` |
| Everything on one page | the Slack app's Home tab, or `/home` on Discord |
| Daemon health | `health`; `reconnect` re-opens the chat connection; `restart` restarts the daemon, stopping any running build or review |
| Renew the Claude login for every session, after hydra posts a login alert | `login` in main |

## Reactions

| Reaction | On | Does |
|---|---|---|
| 👍 / 👎 | the bot's "Stranger danger" message | lets that person speak in that thread, or ignores them ([ACCESS.md](../ACCESS.md#letting-one-person-into-one-thread)) |
| 🔪 | a message the bot posted | deletes it; on a session's first message, also ends that session |
