# Laying out a specialist's workdir

Optional: a practice for setting up a [specialist](specialists.md), not something hydra requires or checks.

A specialist is woken many times, by a schedule or by a message, and a fresh session remembers nothing of the last one. So every file in its `workdir` is shaped by **when it is read**. Decide that first; then write the files.

## When each thing is read

- **At every start: the charter**, who the specialist is and its few hard lines (on the `claude` engine). It lives in `charter.md`, and the workdir's `CLAUDE.md` holds one line, `@charter.md`, because Claude Code looks for that name, not `charter.md`. On another engine, have the kickoff name the charter instead. A file named for its job says what belongs in it; one named for a tool collects everything. Hydra starts the specialist's session with its `workdir` as the working folder ([`app/recovery.ts`](../app/recovery.ts), `reviveSpecialist`), so Claude Code loads the `CLAUDE.md` there, and the charter through it. Claude Code also re-reads both after compacting its context.
- **Only when a session starts fresh: the kickoff.** A refill resumes or forks the old session when it can and reads the kickoff only when it must start fresh; a change to the kickoff makes the next refill start fresh ([refill](specialists.md)). A handoff under the default `letter` protocol does not start fresh: the successor learns its role from its predecessor's letter, not the kickoff. Only `handoff_protocol = "kill_and_respawn"` starts it again from the kickoff ([handoff](handoff.md)).
- **On every wake: what the waking message points at.** A wake by itself re-reads nothing in the workdir: the schedule's `message` names the checklist, and for a person's message the charter says to read it.
- **On demand: everything else**, opened by the step that needs it.
- **Never read, only run: tools.** Deterministic steps as scripts.

## The files

Names are examples; name each file for what it holds.

| File | Holds | Read |
|---|---|---|
| `charter.md` | the charter: who the specialist is, whom it serves, who owns the charter, its few hard lines, the one list of the files below with when each is read, and the line "on every wake, however woken, read `wake-checklist.md` first" | every start |
| `CLAUDE.md` | one line: `@charter.md` | every start |
| `policy.md` (optional) | what the operator tunes: modes, caps, what it may do without asking | every wake, because the checklist opens it |
| `kickoff.md` | a few undated lines: where a fresh session starts (read the state file, then the wake checklist) | when a session starts fresh |
| `wake-checklist.md` | one page of steps for each wake, each naming the file it opens | every wake, because the schedule's `message` and the charter point at it |
| `state.md` | current state only, kept short and rewritten | every wake |
| `log.md` | what happened, newest first, appended | on demand |
| `procedures/<verb>-<object>.md` | one job each | on demand |
| `templates/` | the shapes of what it posts | on demand |
| `tools/` | scripts and their tests | run |
| a JSON state file | status that must stay exact (which items are open, who owns each) | every wake; written only by a tool or one named step |

## Rules

1. **List every reader and every read-time before you write**, then write the files that list calls for.
2. **Who the specialist is and its few hard lines go in the charter; the kickoff only starts the work.** Neither holds dated work or live state. Keep the kickoff to a few lines, since a change to it starts a fresh session at the next refill. Live state goes in the state file, where an edit costs nothing.
3. **What must still hold late in a session goes in the charter; what the operator tunes goes in the policy file.** The charter changes rarely, through its owner. It is re-read; the kickoff is read once and fades as the context grows, and a `letter` handoff does not bring it back. To start each successor from the kickoff, set `handoff_at_pct` with `handoff_protocol = "kill_and_respawn"`. The charter and the policy file are prompts, not controls, and neither can widen what `hydra.toml` allows. There, `can_only_write_to = "workdir"` keeps the specialist's shell and file edits inside the workdir; it does not protect the files in it, or limit what MCP servers and the browser write ([limits](specialists.md#what-restricted-and-write-confined-specialists-cannot-do)).
4. **One fact, one home.** No two files say the same thing, so none can disagree.
5. **The wake checklist is one page of steps, each read and then done.** It opens by reading the state file, and the policy file if there is one, and closes by writing state. It names procedures and never contains them, and it says which file is authoritative for state.
6. **One procedure per job, named in the charter's list of files**, not reached only through another file.
7. **State lives in files:** current (rewritten), history (appended), and exact status (JSON, changed by a tool or one named step). Keep the original ask verbatim; a summary drops detail.
8. **Deterministic work is a tool, not prose.** The checklist says "run `tools/x`", and the script has a test.
9. **Start small; add a rule when a wake goes wrong**, log why, and look for one it lets you remove.

## Useful first

A specialist exists to make its operator's day easier. Every rule takes something from that, so each must earn its place.

- **Each rule names the harm it prevents and what it costs the operator.** Drop a rule whose harm the operator wouldn't care about.
- **Show the operator what a restriction does to their day before they approve it.** Not "read-only", but "so it cannot resolve an incident".
- **Prefer a short loop of judgment to a long procedure.** When a checklist fills with states and gates, something underneath it is usually wrong. Fix that instead.
- **Balance reviews that only add rules.** Someone asks "does this make the specialist worse at its job?"
- **Let the specialist change its own files, and log why, except the four that govern it:** `charter.md`, `CLAUDE.md`, `policy.md` and `kickoff.md`. It proposes a charter change, with the reason, to the owner the charter names, and a change to the other three to the operator. A changed kickoff makes the next refill start fresh, dropping the conversation. This is a practice: hydra does not protect these files.
- **Try it once with the operator watching** before it acts for real. Keep its schedule `paused = true`, send it one wake that asks for the plan only (below), read the answer together, then unpause. The message is an instruction, not a block.

```bash
hydra deliver --to specialist:ops --message "Dry run: read ~/agents/ops/wake-checklist.md, change and send nothing, and reply with what you would do."
```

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

A `restricted = true` specialist loads no `CLAUDE.md`, so no charter, and reads only its workdir ([restricted](specialists.md#what-restricted-and-write-confined-specialists-cannot-do)). So its kickoff carries what the charter would, and is kept as stable; set `handoff_at_pct` with `kill_and_respawn` so each successor starts from it. It cannot edit any file, so the operator makes every change: it keeps no `state.md` or `log.md`, its checklist has no closing write, and what it must remember stays in its thread. Its workdir links nothing outside itself, and its tools are the MCP servers it lists, not scripts.

## Example

```
~/agents/ops/
├── charter.md
├── CLAUDE.md            # one line: @charter.md
├── policy.md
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
