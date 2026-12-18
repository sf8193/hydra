# Walkthrough: one project, one PM, many implementers

One way to run a project on hydra, end to end: a PM session that owns the project, implementer sessions it spawns for each ticket, and the team's Slack channel the PM listens to. Each step shows what you type, what the sessions do, and what you see. Every feature used here has its own page; this one shows how they fit.

```
you ──► PM session (its own thread, bound to #project)
             │  spawn_session(worktree) + send_to_thread(brief)
             ├──► implementer A (own thread, own worktree) ──► PR ──► review ──► report to PM
             └──► implementer B ...
teammates in #project ──tag the bot──► PM session
```

## 1. Start the PM

In your DM with main, or a channel main hears:

```
spawn: PM for the billing project. Read the open tickets, plan the order, and hand each to an implementer.
```

Hydra opens a thread for the new session (say `otter`). That thread is where you talk to the PM: decisions, blockers and results land there. Put what the PM should always know (the repo, the ticket tracker, your merge rules) in the session's first message or in the repo's `CLAUDE.md`/`AGENTS.md`, so a handoff keeps it.

## 2. Bind the PM to the project's channel

In the project's channel (or a thread in it), tell main: "bind otter to this channel". The PM keeps its own thread and now also hears that channel ([ACCESS.md](../ACCESS.md#binding-a-session-to-a-thread)).

What it hears there depends on the channel's `[places."…".access]`: with `mention = true` (the default when you admit a channel), only messages that tag the bot reach it, and `allow` still decides who may speak. Each message arrives with `bot_tagged`. The PM answers a tag with `reply` in that channel. When it needs what was said before the tag, it reads the channel with `fetch_messages`.

## 3. Hand out tickets

The PM spawns one implementer per ticket, each in its own git worktree, and sends it a brief:

- `spawn_session` with `worktree` set to the repo directory: a new session (say `pixel`) in its own thread and worktree, so two implementers never edit the same checkout.
- `send_to_thread(target="pixel", …)` with the brief: the ticket, what done means, what not to touch.

You see each implementer's thread appear. You can read any of them, or steer one directly (`! <message>` in its thread), but you don't have to: the PM is the one talking to them.

## 4. Implementers build and report

Each implementer works in its worktree: builds, runs the checks, gets a review (`review_session`), pushes and opens the PR. A PR a session opens is watched for it, so review comments and CI failures arrive in its own thread and it handles them.

When it is done or stuck, it reports to the PM with `send_to_thread`. Its result or question shows as one line in both threads; the PM reads the full text ([session coordination](../mod/skills/session-coordination/SKILL.md)).

## 5. The PM keeps the project moving

The PM reads each report, checks it, gives the next ticket, and tells you in its thread only what needs you: a decision with its recommendation, a blocker, a PR ready to merge. When its context fills, `handoff` gives it a fresh one that keeps the plan ([handoff.md](handoff.md)).

## 6. Teammates ask the PM

A teammate tags the bot in the project channel: "is the export ticket done?" The message goes to the PM, not to main, and the PM answers there from what it knows of the project. Untagged chatter in the channel doesn't reach it (with `mention = true`), so the team can talk without waking it.

A bound session runs with your account and tools. Set `allow` on the channel to the people whose questions you want it to answer.

## 7. Your part

- **Decide:** answer the PM's numbered questions in its thread.
- **Merge:** in this setup the PM brings you each PR when it's ready, and only you merge.
- **Configure:** hydra.toml (who may speak where, schedules) is yours to edit ([ACCESS.md](../ACCESS.md)).
- **Look in:** `list sessions`, the Home tab, or `peek <name>` when you want to see a session's screen ([commands.md](commands.md)).

You never relay messages between sessions, start implementers by hand, or poll PRs.

## When it's done

`kill session: <name>` ends an implementer whose PR merged (its worktree is removed when nothing would be lost). Ask main to unbind the PM from the channel, then kill it, when the project ends.
