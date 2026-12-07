---
name: config
description: How to change hydra.toml safely. Covers when to use `hydra config add`, `hydra config propose` or a hand edit, the commands that check a change, the `[schedules.*]` keys, and the size limit on a proposal. Use when adding or changing a schedule, specialist or rule in hydra.toml, or when a session wants a config change.
---

# Changing hydra.toml

hydra.toml lives in the daemon's state directory: `<state>/hydra.toml`. The daemon reloads it within a second of a good change and keeps the last good copy if a change does not load.

**A session never writes hydra.toml without the operator's explicit word.** It asks. The operator is the person hydra serves. `hydra config add` writes the file directly, so run it only with that word.

## Which way

| Change | Way | Who runs it |
|---|---|---|
| A **new** `[schedules.<id>]`, `[specialists.<id>]` or `[[rules]]` entry | `hydra config add <fragment.toml>` (try `--dry-run` first) | the operator, or a session with the operator's explicit word |
| **Change** an existing table, or anything `add` refuses | `hydra config propose --why "<reason>" <file>` | anyone; the operator approves |
| A change too big to propose, or `restricted`, `tools`, `mcp_servers`, `sends_to` | hand edit, after a backup | the operator, or a session with their explicit word for that edit |
| A person | `hydra people add` | the operator |

**`config add` only appends.** It keeps the file's text as it is and adds the new tables after it.
- A table already there that loads the same is skipped.
- A table that differs is refused, with the edits that would make it match.
- It takes only `[specialists.*]`, `[schedules.*]` and `[[rules]]`.
- It refuses `restricted`, `tools`, `mcp_servers` and `sends_to` on a specialist, and any `[mcp_servers.*]` table. Those are a hand edit.
- It needs a hydra.toml already in use. It takes `--state-dir`, not `--daemon`.

**`config propose` sends the whole file as it should be after the change.** Copy hydra.toml, edit the copy, and propose the copy.
- The daemon checks that the copy loads, then shows the operator the diff and what it means, with Approve and Reject buttons.
- It writes only on Approve. It keeps a backup first, and refuses if hydra.toml changed since the proposal.
- A proposal expires after 24 hours, or when the daemon restarts.
- `--why` holds at most 300 characters. The file may not pass 256 KB.
- One proposer may have 3 waiting; 10 may wait in all.

**A hand edit:** back up first, into your own scratch directory. Edit, then run the checks below before you walk away.

## The size limit on a proposal

The diff, the summary and `--why` must fit in one chat message, less 300 characters kept for the decision. The operator must see all of it before approving. On Discord that is 1,700 characters. On Slack it is 3,700. A longer proposal is refused with "propose it in smaller steps".

Ways around it:
- **Smaller steps.** Propose one table at a time.
- **A new table:** use `config add`. It has no size limit.
- **A short schedule `message`.** A schedule has no `message_file`. Point the message at a file the session reads: `message = "Read <path> and follow it. Post [done] when finished."` Then change the instructions by editing that file, not hydra.toml.
- **A specialist:** put long instructions in `kickoff_file` (relative to its `workdir`), not `kickoff`.

## Check a change

```
hydra config check <platform>             # loads? errors and warnings, by key
hydra schedules list <platform>           # every schedule and its next run
hydra schedules sync <platform>           # have the daemon load them now
hydra schedules run <platform> <id>       # run one now, to test it
```

`<platform>` is `discord` or `slack`. `config check` must say it loads. Warnings that were already there are not yours; read only what is new.

## Schedule keys

`[schedules.<id>]`: the id is lowercase letters, digits and dashes. `docs/schedules.md` has the detail and `hydra.example.toml` has every key.

| Key | Meaning |
|---|---|
| `cron` | **Required.** Five fields, in local time or the schedule's `timezone`. |
| `target` | `"main"` or `"specialist:<name>"`. Leave it out for `spawn`. |
| `spawn` | `{ idle = "30m", model = "sonnet" }`: a fresh session each run, in place of `target`. It ends when it posts `[done]`, or after `idle` of quiet (default 30m, at most 7d). Needs a `message`. |
| `message` | What is sent, or a spawned session's first words. It carries the operator's authority. |
| `check` | A script whose output is appended to the message. Empty output sends nothing. With no `target` and no `spawn`, it is a sensor and takes no message. |
| `workdir`, `env_file` | The `check` script's folder (absolute, or `~`), and an env file relative to it. |
| `runner` | `"launchd"` (default; fires once) or `"daemon"` (retried until done). |
| `needs`, `alert_after` | Only with `runner = "daemon"`. |
| `timezone` | An IANA name such as `America/Los_Angeles`. Only with `runner = "daemon"`. |
| `paused` | `true` stops it without removing it. |
| `session_name` | Only for a target specialist with `sessions = "per-conversation"`, such as `"review-{isoweek}"`. |

An overlapping `spawn` run is not skipped, so keep `idle` short for a frequent schedule.

```toml
[schedules.weekly-report]
cron = "0 8 * * 1"
runner = "daemon"
timezone = "America/Los_Angeles"
spawn = { idle = "30m", model = "sonnet" }
message = "Read <path> and follow it. Post [done] when finished."
```
