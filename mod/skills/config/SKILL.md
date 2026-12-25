---
name: config
description: How to change hydra.toml safely. Covers when to use `hydra config add`, `hydra config propose` or a hand edit, the commands that check a change, the `[schedules.*]` keys, and the size limit on a proposal. Use when adding or changing a schedule, specialist or rule in hydra.toml, or when a session wants a config change.
---

# Changing hydra.toml

hydra.toml lives in the daemon's state directory: `<state>/hydra.toml`. The daemon reloads it within a second of a good change. If a change does not load, it keeps running on the last good config (held in memory); the file on disk stays broken until someone fixes it.

**A session never writes hydra.toml without the operator's explicit word.** It asks. The operator is the person hydra serves: the person named by `operator` in hydra.toml. Their word is their own message, not a request relayed by someone else or by another session.

`hydra config add` and a hand edit write the file directly. `hydra schedules run` fires a schedule for real: the message goes out with the operator's authority, and a `spawn` schedule opens a real session. Each needs that word.

## Which way

| Change | Way | Who runs it |
|---|---|---|
| A **new** `[schedules.<id>]`, `[specialists.<id>]` or `[[rules]]` entry | `hydra config add <fragment.toml>` (try `--dry-run` first) | the operator, or a session with the operator's explicit word |
| **Change** an existing table, or anything `add` refuses | `hydra config propose --why "<reason>" <file>` | the operator, or a session that is not restricted or write-confined; the operator approves |
| A change refused as too big, or a key that says what a specialist may reach | hand edit, after a backup | the operator, or a session with their explicit word for that edit |
| A person | `hydra people add` | the operator |

**`config add` only appends.** It keeps the file's text as it is and adds the new tables after it.
- A table already there that loads the same is skipped.
- A table that differs is refused, with the edits that would make it match.
- It takes only `[specialists.*]`, `[schedules.*]` and `[[rules]]`.
- It refuses the keys that say what a specialist may reach (`RESTRICTION_KEYS` in `config/load-specialists.ts`: `restricted`, `can_only_write_to`, `cannot_read`, `deny_commands`, `browser_profile`, `tools`, `mcp_servers`, `sends_to`), and any `[mcp_servers.*]` table. Those are a hand edit.
- It needs a hydra.toml already in use. It takes `--state-dir`, not `--daemon`.

**`config propose` sends the whole file as it should be after the change.** Copy hydra.toml, edit the copy, and propose the copy.
- The daemon checks that the copy loads, then shows the operator the diff and what it means, with Approve and Reject buttons.
- It writes only on Approve. It keeps a backup first, and refuses if hydra.toml changed since the proposal.
- A proposal expires after 24 hours. Waiting proposals survive a daemon restart.
- `--why` holds at most 300 characters. The file may not pass 256 KB.
- One proposer may have 3 waiting; 10 may wait in all.
- **Void a proposal you no longer stand behind:** `hydra config void <id>`. Its card loses its buttons and says you voided it, and the operator has one less card to clear. Only the session that proposed it can, from its own shell.
- **Replace one in a step:** `hydra config propose --replaces <id> --why "<reason>" <file>` voids `<id>` once the new proposal reaches the operator. If the new one is refused, the old one still waits.

A restricted or write-confined session cannot reach the daemon socket, so it cannot propose. It asks the operator to make the change.

**A hand edit:** back up first, into your own scratch directory. Edit, then run the checks below before you walk away.

## The size limit on a proposal

The operator must see all of a change before approving it. The approval is one chat message: 1,700 characters on Discord, 3,700 on Slack (300 are kept for the decision). It holds a header line, your `--why`, the summary of what the change means, the diff and a footer.

- **On Discord, a longer diff is attached whole** to that message as a `.diff` file, and the message counts the lines added and removed. `config propose` says so when it does. The diff may not pass 256 KB.
- **On Slack, a longer proposal is refused** ("propose it in smaller steps"): Slack posts a file as a message of its own, apart from the buttons.
- **Refused on both:** a summary that does not fit the message by itself, and a change whose first and last changed lines are more than 1,500 lines apart, however few lines change.

Ways around it:
- **Smaller steps.** Propose one table at a time.
- **A new table:** `config add` has no size limit. It writes without an approval click, so it needs the operator's word.
- **A short schedule `message`.** A schedule has no `message_file`. Point the message at a file the session reads: `message = "Read <path> and follow it. Post [done] when finished."` Then change the instructions by editing that file, not hydra.toml.
- **A specialist:** put long instructions in `kickoff_file` (relative to its `workdir`), not `kickoff`.

## Check a change

```
hydra config check [<platform>]           # does the live hydra.toml load? errors and warnings, by key
hydra schedules list <platform>           # every schedule and its next run
hydra schedules sync <platform>           # have the daemon load them now
hydra schedules run <platform> <id>       # fires it for real; needs the operator's word
```

`<platform>` is `discord` or `slack`; `config check` can leave it out. It checks the live file, so it checks a hand edit or an `add`, not a proposed copy: the daemon checks a proposal itself. It must say the file loads. Warnings that were already there are not yours; read only what is new.

## Schedule keys

`[schedules.<id>]`: the id is lowercase letters, digits and dashes. `docs/schedules.md` has the detail and `hydra.example.toml` has every key.

| Key | Meaning |
|---|---|
| `cron` | **Required.** Five fields, in local time or the schedule's `timezone`. |
| `target` | `"main"` or `"specialist:<name>"`. Leave it out for `spawn`. |
| `spawn` | `{ idle = "30m", model = "sonnet" }`: a fresh session each run, in place of `target`. It ends when it posts `[done]`, or after `idle` of quiet (default 30m, at most 7d). Needs a `message`. |
| `message` | What is sent, or a spawned session's first words. It carries the operator's authority. |
| `check` | A script whose output is appended to the message. Empty output sends nothing. With no `target` and no `spawn`, it is a sensor and takes no message. |
| `workdir`, `env_file` | The `check` script's folder (absolute, or `~`), and an env file (absolute, or relative to `workdir`). |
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

## Recipes: "I want to ..."

`config check` proves the file **loads**, not that anything **hears** the change. After each recipe, confirm with the last step.

| I want to | Tables | Notes |
|---|---|---|
| Hear a Slack channel | `[places."slack:<C id>".access]` with `allow` (required, never empty: `[people]` ids or `["anyone"]`), `listen`, `mention` | The operator tagging the bot in the channel adds this entry (`docs/slack.md`). A write needs the operator's word. |
| Hear another app (incident.io, a bot) | `[people.<id>]` with `addresses = ["slack:U<the app's user id>"]`, and its id in the place's `allow` | An undeclared app is dropped. A post Slack labels `subtype: bot_message` is dropped at the gateway even when declared (`gateways/slack.ts`). The user id is the post's author. `hydra people add <id> slack:U…` writes the entry. A `[people]` entry can reach every specialist without `reachable_by`: give specialists the app should not reach a narrower `reachable_by = ["role:<name>"]`. |
| One session per post or thread | `[specialists.<n>]` with `sessions = "per-conversation"`, `idle`, `workdir`, `kickoff_file`; `[[rules]]` with `place` and `target = "specialist:<n>"`; and a declared connector app `[slack.apps.<id>]` (`hydra slack manifest <id>` makes its manifest) | Rules route only through the connector, so without `[slack.apps.<id>]` this loads but hears nothing (`config check` warns). The first two recipes use the gateway; this one uses the connector. `hydra config add` can write the specialist and the rule, not `[people]` or `[places]`. |
| Pause a schedule | Schedules: `paused = true`. Rules and specialists have no pause: remove the table | |
| Run a command on a clock | `[schedules.<id>]` | See the keys above. |

**Confirm it is heard:** post once, then read the daemon log (the file named by `HYDRA_LOG` in the daemon's environment). A message from an undeclared app that tags the bot is logged as "dropped a message that tags this bot, from another app" on the gateway (only in a DM or an admitted channel), and as "it is from another app that hydra.toml does not declare" on the connector (the one-session-per-post recipe). `hydra route` needs a connector app declared, so on a gateway-only setup it only says `no app "default"`.

**CLI not on the PATH:** run `bun <hydra checkout>/cli/hydra.ts --state-dir <state dir> <command>`.
