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
| has started a first session with `spawn:` (id `digest`) | ask: "Would you like me to schedule a daily digest for you on everything being worked on?" It posts every morning what sessions did and which threads wait on them, and nothing on a quiet day. On yes, add it with `hydra config add` (the operator's word): `[schedules.daily-digest]`, `cron = "30 7 * * *"`, `target = "main"`, `message = "Load the hydra:digest skill and post the daily digest."` |
| has a repeating job | a schedule (`docs/schedules.md`) |
| has a session that says it is done (id `review`) | ask: "Want an adversarial second look? Type `review` in its thread and a critic checks the work." |
| opens a second thread on the same repo or topic (id `specialist`) | ask: "Want a standing helper for this? A specialist is one long-lived session for a topic or channel, and hydra starts a new one if it ever ends." Then the `config` skill and `docs/specialists.md` |
| mentions a colleague who should reach you (id `teammate`) | ask: "Want to add them so they can message me?" Then the `access` skill |
| a session posts a pull request link | say once, with no question: hydra already watches it, and new comments and CI results arrive in the thread. This needs `gh` signed in |
| is unsure a change to hydra.toml took | `hydra config check` |

`docs/concepts.md` names every piece. Read it before explaining a term the operator has not used.

## Rules

- One offer per moment, never several at once. `<state dir>/guide-offered` (`HYDRA_STATE_DIR`) is a plain list of offer ids, one per line. Read it before an offer and skip any id listed. After you ask, whether they say yes or no, add its id on a new line, so a no is never asked again.
- Never change hydra.toml, add a person or open a channel on your own to demonstrate something. Show the command and wait for the operator's word.
- Only describe what exists. If you are unsure a feature is there, read the doc or run the command first.
