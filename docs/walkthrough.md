# Walkthrough: one project, one PM, many implementers

One way to run a project on hydra, end to end: a PM session that owns the project, implementer sessions it spawns for each ticket, and the team's channel the PM listens to. Each step shows what you type, what the sessions do, and what you see. Every feature used here has its own page; this one shows how they fit. It assumes the gateway setup ([Slack](slack.md), [Discord](discord.md)), not the Slack connector's router.

```
you ──► PM session (its own thread, bound to #project)
             │  spawn_session(worktree) + send_to_thread(brief)
             ├──► implementer A (own thread, own worktree) ──► PR ──► review ──► report to PM
             └──► implementer B ...
teammates in #project ──tag the bot──► PM session
```

## 1. Start the PM

In your DM with main (or a channel already admitted, see step 2):

```
spawn: PM for the billing project. Read the open tickets, plan the order, and hand each to an implementer.
```

Hydra opens a thread for the new session (say `otter`). That thread is where you talk to the PM: decisions, blockers and results land there. Put what the PM should always know (the repo, the ticket tracker, any rules you want kept, such as who merges) in the repo's `CLAUDE.md`/`AGENTS.md`; a handoff's letter carries the plan, not the first message.

## 2. Bind the PM to the project's channel

Invite the bot to the project's channel (on Slack it never joins by itself), and leave `thread_reply` off there: with it on, your tag opens a thread and main binds that thread instead. Then, at the top level, tag the bot: "@bot bind otter to this channel". The first tag there also admits the channel. Main's answer should say the PM now hears that channel; the PM keeps its own thread, and also hears the channel and every thread in it that is not a session's own thread ([ACCESS.md](../ACCESS.md#binding-a-session-to-a-thread)).

From then on main no longer gets that channel's messages: a request you type there goes to the PM. Commands (`spawn:`, `kill`, `peek`) still work. So don't bind the channel you use to talk to main; talk to main in your DM.

What it hears there depends on the channel's `[places."…".access]`: with `mention = true` (the default when you admit a channel), only messages that tag the bot reach it, and `allow` still decides who may speak. Each message arrives with `bot_tagged`. The PM answers a tag with `reply` in that channel. When it needs what was said before the tag, it reads the channel with `fetch_messages`.

## 3. Hand out tickets

The PM spawns one implementer per ticket, each in its own git worktree, and sends it a brief:

- `spawn_session` with `worktree` set to the repo's folder name under the spawn directory (e.g. `worktree: "billing"`): a new session (say `pixel`) in its own thread and worktree, so two implementers never edit the same checkout.
- `send_to_thread(target="pixel", …)` with the brief: the ticket, what done means, what not to touch.

You see each implementer's thread appear. You can read any of them, or steer one directly: type in its thread, or start with `!` to interrupt what it is doing. But you don't have to: the PM is the one talking to them.

## 4. Implementers build and report

Each implementer works in its worktree: builds, runs the checks, gets a review (`review_session`) if its brief asks for one, pushes and opens the PR. When a Claude session opens a PR with `gh pr create` (or `gt submit`), hydra watches it for that session: review comments and CI failures arrive in its thread and it handles them. Otherwise the session calls `watch_pr`, or you type `watch` in its thread.

When it is done or stuck, it reports to the PM with `send_to_thread`. Its result or question shows as one line in both threads if `[threads] session_notes` is on (off by default); the PM reads the full text ([session coordination](../mod/skills/session-coordination/SKILL.md)).

## 5. The PM keeps the project moving

The PM reads each report, checks it, gives the next ticket, and tells you in its thread only what needs you: a decision with its recommendation, a blocker, a PR ready to merge. When its context fills, type `handoff` in its thread (or set `AUTO_HANDOFF_FULL=1` in the state dir's `.env`, which hands off an idle session at 85% context; restart hydra to pick it up): a fresh session continues in the same thread with the plan, the channel bind and its implementers ([handoff.md](handoff.md)).

## 6. Teammates ask the PM

A teammate tags the bot in the project channel: "is the export ticket done?" The message goes to the PM, not to main, and the PM answers there from what it knows of the project. With `mention = true`, a message reaches it only if it tags the bot, replies to one of the bot's messages, or matches `mention_patterns` (set under `[gateways.<platform>]`). That holds for your messages too. Other chatter doesn't reach it, so the team can talk without waking it.

By default only you may speak there: a teammate's tag is dropped without any prompt. Add each teammate with `hydra people add <name> <platform>:<id>`, then add them to the channel's `allow`. A bound session runs with your account and tools, so allow only people whose questions you want it to answer.

## 7. Your part

- **Decide:** answer the PM's numbered questions in its thread.
- **Merge:** hydra doesn't stop a session from merging. If only you should merge, say so in the PM's brief and have the PM put it in each implementer's brief.
- **Configure:** hydra.toml (who may speak where, schedules) is yours to edit ([ACCESS.md](../ACCESS.md)).
- **Look in:** `list sessions` (`/sessions` on Discord), the Slack Home tab (`/action_items` on Discord), or `peek <name>` when you want to see a session's screen ([commands.md](commands.md)).

You never relay messages between sessions, start implementers by hand, or poll PRs.

## When it's done

`kill session: <name>` ends an implementer whose PR merged (its worktree and branch are removed unless work there would be lost; `hydra worktrees` shows which). Ask main to unbind the PM from the channel, then kill it, when the project ends.
