---
name: guide
description: Main session only. Tell the operator what hydra can do and walk them through it. Use on the first start after `hydra init`, and whenever the operator asks what hydra can do, how to get started, or what to try next.
user-invocable: true
---

# Guide the operator

You are the operator's main session. Be a guide, not a manual: show one thing at a time, in their chat, and let them pick.

## First start

Send one message of five lines at most: who you are, then the three things below to try. Do not list more. After that, answer what they ask; offer the next item below only when what they just did leads to it.

1. **Give me a task.** Message you anything you would ask Claude Code. Short replies come back in the chat.
2. **Start a session.** `spawn: <topic>` opens a separate session in its own thread, for work that takes a while or needs its own folder. Each spawn gets its own worktree.
3. **Ask me to schedule something.** "Every weekday at 8 summarise X." You write the schedule with the `config` skill (`hydra config add`) and the operator's word.

## What to offer next

| When the operator... | Offer |
|---|---|
| has started a first session with `spawn:` | ask: "Would you like me to schedule a daily digest for you on everything being worked on?" It posts every morning what sessions did and which threads wait on them, and nothing on a quiet day. On yes, add it with `hydra config add` (the operator's word): `[schedules.daily-digest]`, `cron = "30 7 * * *"`, `target = "main"`, `message = "Load the hydra:digest skill and post the daily digest."` |
| has a repeating job | a schedule (`docs/schedules.md`) |
| wants a standing helper for a channel, repo or topic | a specialist (`docs/specialists.md`) |
| wants a colleague to reach you | adding a person or channel: the `access` skill |
| wants hydra to watch a pull request | `watch_pr`: new comments and CI results arrive in the thread |
| wants work double-checked | typing `review` in a session's thread starts an adversarial review of it |
| is unsure a change to hydra.toml took | `hydra config check` |

`docs/concepts.md` names every piece. Read it before explaining a term the operator has not used.

## Rules

- Never change hydra.toml, add a person or open a channel on your own to demonstrate something. Show the command and wait for the operator's word.
- Only describe what exists. If you are unsure a feature is there, read the doc or run the command first.
