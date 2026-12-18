# Schedules

A schedule is a clock that sends a message to a specialist, to `main`, or to a fresh session each run. It is declared in `<state>/hydra.toml` under `[schedules.<id>]`: `cron` (5 fields, local time or the schedule's `timezone`), `target` (`specialist:<name>` or `main`) or `spawn = { idle, model }` (a fresh session each run), `message`, and an optional `check` script whose output is appended (empty output sends nothing). A schedule's message carries the operator's authority, and a failure alerts the operator. A run to a `sessions = "per-conversation"` specialist opens a fresh session in a new thread each time. Every key is in [`hydra.example.toml`](../hydra.example.toml).

The smallest schedule sends main a message on a clock:

```toml
[schedules.morning]
cron = "0 9 * * 1-5"      # 09:00 on weekdays, this Mac's time
target = "main"
message = "Morning brief: what needs me today?"
```

A fuller one, to a per-conversation specialist with a check script:

```toml
[schedules.ledger-review]
cron = "0 11 * * FRI"
runner = "daemon"
needs = ["internet"]
check = "~/ledger/review-check.sh"
target = "specialist:ledger-review"    # a per-conversation specialist: each run, a fresh session in a new thread
session_name = "review-{isoweek}"      # that session's name, and its thread title's suffix: review-w49
```

**Old `jobs.toml`** keeps running as before until `hydra migrate` moves it (see [`jobs.example.toml`](../jobs.example.toml)). Each job becomes a schedule with the same id, so its state and launchd entry carry over, and the dry run shows each schedule's next slot and runner.

**Commands.** `hydra schedules sync <platform>` loads them now and registers launchd ones (the daemon also does this whenever hydra.toml changes). `schedules list` shows each one's runner, next run and last result; `schedules run <platform> <name>` runs one now; `schedules mark-done` covers a daemon schedule's slot without running it.

- **Fresh session per run:** `spawn = { idle = "5m", model = "sonnet" }` in place of `target` opens a new session in the home channel each run, with `message` as its first words. It ends when it posts `[done]` or after `idle` of quiet (default 30m). Use it for one-off work that needs no standing specialist. The session runs where hydra's sessions run (`SPAWN_CWD`); the schedule's `workdir` is only its `check`'s folder. A run that ends only on `idle` (no `[done]`) stays alive that long, and an overlapping run is not skipped, so a frequent schedule with a long `idle` keeps about `idle` divided by the interval sessions alive.
- **Session name:** `session_name = "review-{isoweek}"` names the session a run to a per-conversation specialist opens, and so the suffix of its thread's title (`… · review-w49`). Without it the session is named `<specialist>_<conversation>` (`ledger-review_clock-jobs-ledger-review-2026-12-04t19-00-00-000z`). `{isoweek}` is the run's ISO-8601 week, `w01` to `w53`, in the schedule's `timezone` (else local), at the slot's time, so a retry renders the same week. A name already held (by a session that is running or still recorded, a specialist's id, or a catalog name) takes the first free of `-2` … `-99`; once a session has ended its name is free again, since the next run finds its thread by its conversation, never by its name. Lowercase letters, digits and single dashes, starting with a letter; it renders to at most 21 characters, so with a suffix it stays within 24. Two schedules for one specialist say whose run each is: `review-{isoweek}-ana`, `review-{isoweek}-ben`. Only where `target` is a per-conversation specialist; anywhere else `hydra config check` refuses it.
- **Pausing:** `paused = true` keeps the table, validated, without it ever firing. Unpausing starts at the next slot and never runs one missed while paused.
- **Time zone:** `timezone = "Asia/Dubai"` (an IANA name) makes `cron` that zone's wall-clock time. It needs `runner = "daemon"`. A time that does not exist (spring forward) runs just after the gap; one that happens twice runs once.

## `runner`

The runner decides what triggers a schedule; delivery to a session is always the daemon's. **`launchd` (the default) tries once, whatever happens. `daemon` keeps trying, as long as hydra runs.**

| On Friday at 11:00… | `launchd` | `daemon` |
|---|---|---|
| the lid is shut until 14:00 | runs at 14:00 on wake, once | runs at 14:00 on wake, once |
| Wi-Fi is down | runs, fails, and is gone until next Friday | waits (`needs = ["internet"]`), runs when you're back online |
| the check hits an API error | fails, alerts, gone until next Friday | retries with back-off; you're told only if it still fails after `alert_after` |
| the hydra daemon is down | the check runs; its output is delivered once hydra is back | waits for the watchdog to restart hydra, then runs |

Pick `daemon` for obligations (a review that has to happen this week); pick `launchd` for keepalives and probes, or anything that must run while hydra itself is broken. `needs` and `alert_after` need `runner = "daemon"`.

The daemon expects every launchd slot to report: a slot with no result 35 minutes after it is a failure (`no report for <slot>`), which is how a broken checkout, an unloaded entry or a macOS permission denial shows up instead of silence. Slots nobody was watching (the machine asleep, the daemon down) are never counted.

Flows: [`flow-jobs-dispatch.mmd`](../diagrams/flow-jobs-dispatch.mmd) (a daemon slot), [`flow-jobs-launchd.mmd`](../diagrams/flow-jobs-launchd.mmd) (a launchd slot), [`flow-jobs-sync.mmd`](../diagrams/flow-jobs-sync.mmd).
