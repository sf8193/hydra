# Laying out a specialist's workdir

Optional: a practice for setting up a [specialist](specialists.md), not something hydra requires or checks.

In this doc, `CLAUDE.md` means the specialist's own file in its workdir, one per specialist: not the operator's global `~/.claude/CLAUDE.md`, and not the repo's.

A specialist is woken many times, by a schedule or by a message, and a fresh session remembers nothing of the last one. So every file in its `workdir` is shaped by **when it is read**. Decide that first; then write the files.

## When each thing is read

- **At every start: `CLAUDE.md` in the workdir** (on the `claude` engine). Hydra starts the specialist's session with its `workdir` as the working folder ([`app/specialist-deliver.ts`](../app/specialist-deliver.ts), the `cwd` passed to `reviveThread`), so Claude Code loads the `CLAUDE.md` there ([`hydra.example.toml`](../hydra.example.toml): "Its CLAUDE.md, skills and files live there"). Claude Code also re-reads it after compacting its context.
- **Only when a session starts fresh: the kickoff.** A refill resumes or forks the old session when it can and reads the kickoff only when it must start fresh; a change to the kickoff makes the next refill start fresh ([refill](specialists.md)). A handoff under the default `letter` protocol does not start fresh: the successor learns its role from its predecessor's letter, not the kickoff. Only `handoff_protocol = "kill_and_respawn"` starts it again from the kickoff ([handoff](handoff.md)).
- **On every wake: what the waking message points at.** Nothing in the workdir is re-read on its own; a schedule's `message` or a person's message has to name it.
- **On demand: everything else**, opened by the step that needs it.
- **Never read, only run: tools.** Deterministic steps as scripts.

## The files

Names are examples; name each file for what it holds.

| File | Holds | Read |
|---|---|---|
| `CLAUDE.md` | only what never changes: who the specialist is, whom it serves, its few hard lines, and the one list of the files below with when each is read | every start |
| `write-grants.md` | what the operator tunes: what the specialist may write, its modes, its caps | every wake, because the checklist opens it |
| `kickoff.md` | a few undated lines: where a fresh session starts (read the state file, then the wake checklist) | when a session starts fresh |
| `wake-checklist.md` | one page of steps for each wake, each naming the file it opens | every wake, because the schedule's `message` points at it |
| `state.md` | current state only, kept short and rewritten | every wake |
| `log.md` | what happened, newest first, appended | on demand |
| `procedures/<verb>-<object>.md` | one job each | on demand |
| `templates/` | the shapes of what it posts | on demand |
| `tools/` | scripts and their tests | run |
| a JSON state file | status that must stay exact (which items are open, who owns each) | written by a tool or one named step |

## Rules

1. **List every reader and every read-time before you write**, then write the files that list calls for.
2. **Who the specialist is and its few hard lines go in `CLAUDE.md`; the kickoff only starts the work.** Neither holds dated work or live state. Keep the kickoff to a few lines, since a change to it starts a fresh session at the next refill. Live state goes in the state file, where an edit costs nothing.
3. **What must still hold late in a session, and never changes, goes in `CLAUDE.md`.** What a person tunes goes in a policy file, named for what it holds, that the operator and the specialist both edit freely; a decision is never parked in the always-loaded file. `CLAUDE.md` is re-read; the kickoff is read once and fades as the context grows, and a `letter` handoff does not bring it back. To start each successor from the kickoff, set `handoff_at_pct` with `handoff_protocol = "kill_and_respawn"`.
4. **One fact, one home.** No two files say the same thing, so none can disagree.
5. **The wake checklist is one page of read-do steps.** It opens by reading state and closes by writing it. It names procedures and never contains them, and it says which file is authoritative for state.
6. **One procedure per job, named in `CLAUDE.md`'s list of files**, not reached only through another file.
7. **State lives in files:** current (rewritten), history (appended), and exact status (JSON, changed by a tool or one named step). Keep the original ask verbatim; a summary drops detail.
8. **Deterministic work is a tool, not prose.** The checklist says "run `tools/x`", and the script has a test.
9. **Start small; add a rule when a wake goes wrong**, and log why.

## Useful first

A specialist exists to make its operator's day easier. Every rule costs that, so each must earn its place.

- **Each rule names the harm it prevents and what it costs the operator.** A rule with no harm the operator would care about goes.
- **Show the operator a restriction's day-to-day effect before they approve it.** "Read-only" is not enough; say "so it cannot resolve an incident".
- **A short judgment loop beats a long procedure.** A ledger of states, gates and ask-once tokens is compensating machinery: a sign the foundation is wrong.
- **A review that only adds rules needs a counterweight.** Someone owns "does this make the specialist worse at its job?", and a round that adds a rule says what it removes.
- **The specialist may change every file except `CLAUDE.md`**, and logs why in `log.md`. `CLAUDE.md` has one owner, an owner the operator names; the specialist sends that owner a change with its reason. If every change needs the operator, the operator has become its operator.
- **Run it dry once, with the operator watching,** before it acts for real.

## Woken by a schedule, woken by a message

| | Woken by a [schedule](schedules.md) | Woken by a message in its thread |
|---|---|---|
| What arrives | the schedule's `message`, with its `check` output appended | a person's or a session's message |
| Whose authority | the operator's: the message is config | the sender's ([what a session's message carries](specialists.md#what-restricted-and-write-confined-specialists-cannot-do)) |
| What it should say | `Read <workdir>/wake-checklist.md and follow it.` | nothing about procedure |
| What follows | keep that file's name stable: renaming it means editing the schedule in `hydra.toml` | it re-reads only what the message, or its own rules, point to |
| When it can't arrive on time | the machine asleep or hydra down: only the latest missed slot runs, once ([`owedSlot`](../shared/jobs.ts) in `shared/jobs.ts`; [runner](schedules.md#runner)) | no session home: the operator's message is held, the specialist refilled, and the message delivered; after 60 minutes it is given up and the thread told ([specialists](specialists.md)) |

A specialist woken both ways keeps one checklist and starts each wake by asking which kind it is.

## A restricted specialist

A `restricted = true` specialist loads no `CLAUDE.md` and reads only its workdir ([restricted](specialists.md#what-restricted-and-write-confined-specialists-cannot-do)). So its kickoff carries what `CLAUDE.md` would, and is kept as stable; set `handoff_at_pct` with `kill_and_respawn` so each successor starts from it. Its workdir links nothing outside itself, and its tools are the MCP servers it lists, not scripts.

## Example

```
~/agents/ops/
├── CLAUDE.md
├── kickoff.md
├── wake-checklist.md
├── state.md
├── log.md
├── procedures/
│   ├── triage-alert.md
│   └── close-out.md
├── templates/
│   └── status-post.md
└── tools/
    ├── open-items.ts
    └── open-items.test.ts
```

```toml
[specialists.ops]
workdir = "~/agents/ops"
kickoff_file = "kickoff.md"           # relative to the workdir

[schedules.ops-wake]
cron = "0 * * * *"
target = "specialist:ops"
message = "Read ~/agents/ops/wake-checklist.md and follow it."
```
