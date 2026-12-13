# Laying out a specialist's workdir

Optional: a practice for setting up a [specialist](specialists.md), not something hydra requires or checks.

A specialist is woken many times, by a schedule or by a message, and a fresh conversation remembers nothing of the last one. So every file in its `workdir` is shaped by **when it is read**. Decide that first; then write the files.

## When each thing is read

- **At every start: `CLAUDE.md` in the workdir.** Hydra starts the specialist's session with its `workdir` as the working folder ([`app/specialist-deliver.ts`](../app/specialist-deliver.ts), the `cwd` passed to `reviveThread`), so Claude Code loads the `CLAUDE.md` there ([`hydra.example.toml`](../hydra.example.toml): "Its CLAUDE.md, skills and files live there"). Claude Code also re-reads it after compacting a conversation.
- **Once per conversation: the kickoff** (`kickoff`, or `kickoff_file`, relative to the workdir). A refill resumes the old conversation when it can, else forks it, and starts a fresh one from the kickoff only as the last step ([refill](specialists.md)); a resumed conversation does not read it again. Hydra stores a hash of the kickoff each conversation was born under, so **any edit to the kickoff starts a fresh conversation** at the next refill, `resume`, `respawn` or boot recovery. `handoff_protocol = "kill_and_respawn"` also starts fresh from the kickoff.
- **On every wake: what the waking message points at.** Nothing in the workdir is re-read on its own; a schedule's `message` or a person's message has to name it.
- **On demand: everything else**, opened by the step that needs it.
- **Never read, only run: tools.** Deterministic steps as scripts.

## The files

Names are examples; name each file for what it holds.

| File | Holds | Read |
|---|---|---|
| `CLAUDE.md` | who the specialist is, whom it serves, its hard rules, and the path to every file below | every start |
| `kickoff.md` | a few undated lines: where a new conversation starts (read the state file, then the wake checklist) | once per conversation |
| `wake-checklist.md` | one page of steps for each wake, each naming the file it opens | every wake, because the schedule's `message` points at it |
| `state.md` | current state, kept short and rewritten; its first screen is the reading map (each file, and when it is read) | every wake |
| `log.md` | what happened, newest first, appended | on demand |
| `procedures/<verb>-<object>.md` | one job each | on demand |
| `templates/` | the shapes of what it posts | on demand |
| `tools/` | scripts and their tests | run |
| a JSON state file | status that must stay exact (which items are open, who owns each) | written by a tool or one named step |

## Rules

1. **Map before you write.** List every reader and every read-time, then write the files the map calls for.
2. **The foundation goes in `CLAUDE.md`; the kickoff only starts the work.** Both hold only what is true for the specialist's whole life: no dated work, no live state. Keep the kickoff to a few lines, since every edit to it starts a fresh conversation. Live state goes in the state file, where an edit costs nothing.
3. **What must still govern a late wake goes in `CLAUDE.md`.** It is re-read; the kickoff is read once and fades as the conversation grows. `handoff_at_pct` ([handoff](handoff.md)) replaces a long-lived session before it gets there.
4. **One fact, one home.** No two files say the same thing, so none can disagree.
5. **The wake checklist is one page of read-do steps.** It opens by reading state and closes by writing it. It names procedures and never contains them, and it says which file is authoritative for state.
6. **One procedure per job, linked straight from the reading map**, not reached only through another file.
7. **State lives in files:** current (rewritten), history (appended), and exact status (JSON, changed by a tool or one named step). Keep the original ask verbatim; a summary drops detail.
8. **Deterministic work is a tool, not prose.** The checklist says "run `tools/x`", and the script has a test.
9. **Start small; add a rule when a wake goes wrong**, and log why.

## Woken by a schedule, woken by a message

| | Woken by a [schedule](schedules.md) | Woken by a message in its thread |
|---|---|---|
| What arrives | the schedule's `message`, with its `check` output appended | a person's or a session's message |
| Whose authority | the operator's: the message is config | the sender's ([what a session's message carries](specialists.md#what-restricted-and-write-confined-specialists-cannot-do)) |
| What it should say | `Read <workdir>/wake-checklist.md and follow it.` | nothing about procedure |
| What follows | keep that file's name stable: renaming it means editing the schedule in `hydra.toml` | it re-reads only what the message, or its own rules, point to |
| Missed slots | only the latest missed slot runs, once ([`owedSlot`](../shared/jobs.ts) in `shared/jobs.ts`; the lid-shut row in [schedules](schedules.md#runner)) | the operator's message waits, and is delivered once the specialist is refilled ([specialists](specialists.md)) |

A specialist woken both ways keeps one checklist and starts each wake by asking which kind it is.

## A restricted specialist

A `restricted = true` specialist loads no `CLAUDE.md`, and reads only its workdir with `Read`, `Grep` and `Glob` ([restricted](specialists.md#what-restricted-and-write-confined-specialists-cannot-do)). So its kickoff carries the foundation and is kept as stable as `CLAUDE.md` would be; its workdir is self-contained, linking nothing outside it; and its tools are the MCP servers it lists, not scripts.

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
kickoff_file = "kickoff.md"

[schedules.ops-wake]
cron = "0 * * * *"
target = "specialist:ops"
message = "Read ~/agents/ops/wake-checklist.md and follow it."
```
