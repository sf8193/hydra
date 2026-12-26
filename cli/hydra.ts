#!/usr/bin/env bun

import { spawnSync } from 'child_process'
import { setWebKey, webKey } from './web-key.js'
import { webAllowed, webPhone } from './web-phone.js'
import { randomUUID } from 'crypto'
import { join, resolve } from 'path'
import { resolveConfig, resolveSocket, discoverSockets, pickSocket, sendRequest, printResponse, SPAWNING_REQUEST_TIMEOUT_MS } from './helpers.js'
import type { CLIResponse } from '../shared/cli-protocol.js'
import {
  lifecycleUp, lifecycleDown, lifecycleRestart,
  lifecycleWatchdog, lifecyclePreflight,
  lifecycleInstall, lifecycleUninstall,
  type InstallOpts,
} from './lifecycle.js'
import { peek } from './peek.js'
import { parseKillArgs } from './kill-args.js'
import { ROUTE_USAGE, routeFlags } from '../routing/route-request.js'
import { migrateCommand } from './migrate.js'
import { initPlatform, promptPlatform, type InitOptions } from './init.js'
import { browserMain } from './browser.js'
import { peopleCommand } from './people.js'
import { configAddCommand } from './config-add.js'
import { configProposeCommand, configVoidCommand } from './config-propose.js'
import { progressCommand } from './progress.js'
import { configCheckCommand } from './config-check.js'
import { slackCommand } from './slack.js'
import { attachArgv } from '../infra/host/ssh-argv.js'
import { eventsCommand } from './events.js'
import { progressLogCommand } from './progress-log.js'
import { postCommand } from './post.js'
import { deliverCommand } from './deliver.js'
import { readBootRefusal } from './boot-refusal.js'
import { bootRefusal } from '../infra/migrate.js'
import { isPlatform, jobsAttempt, jobsLaunchdRun, jobsList, jobsMarkDone, jobsRun, jobsSync } from './jobs.js'
import { parseAttemptArgs } from '../shared/jobs.js'
import { ENGINE_ALIAS_ENTRIES } from '../shared/constants.js'
import { GATEWAY_PLATFORMS } from '../shared/gateways/index.js'

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

/** A bind to a session's thread posts its notice before answering: two Slack posts at most (the thread, then the operator's DM), each up to 35 s. */
const BIND_REQUEST_TIMEOUT_MS = 120_000

const USAGE = `hydra — manage hydra daemons and sessions

Setup:
  hydra init [discord|slack]           Guided first-time setup (tokens, operator pairing, .env, hydra.toml, install); asks for the platform on a terminal when omitted
    --name <bot>                       Bot name for the Slack manifest
    --cwd <path>                       Working directory for spawned sessions
    --config-dir <path>                Claude config dir (default: ~/.claude)
    --operator <user id>               Skip DM pairing and set your user ID directly
  hydra install <platform>             Install bridge, CLI and watchdog (launchd or systemd), run preflight
    --cwd <path>                       Working directory for spawned sessions
    --config-dir <path>                Claude config dir (default: ~/.claude)
  hydra uninstall <platform>           Remove the watchdog

  hydra web phone                      What is still missing before the web app opens on a phone (changes nothing)
  hydra web key | ssh <other> hydra web key --set
                                       Give another web hydra this one's alert key, so one phone hears from both

Schedules (hydra.toml's [schedules]; <state dir>/jobs.toml until \`hydra migrate\` moves it there):
  hydra schedules list <platform>      Each schedule's runner, next run and last result
  hydra schedules sync <platform>      Have the daemon load them now, and register runner = "launchd" ones with launchd
  hydra schedules run <platform> <name>  Run one now, through the daemon; Ctrl-C cancels it
  hydra schedules mark-done <platform> <name>  Mark a daemon schedule's latest slot done without running it
  A schedule's runner is launchd unless it says runner = "daemon"; delivery is always the daemon's.
  \`hydra jobs …\` is the same command, for now.

Lifecycle:
  hydra up <platform>                  Start daemon + byte
  hydra down <platform>                Stop byte + daemon
  hydra restart <platform>             Restart with module validation (validates before kill)
  hydra restart <platform> --fast      Skip module validation (compile check only)
  hydra restart <platform> --dry-run   Say whether the daemon would start (or why not); stops nothing
  hydra restart <platform> --force     Restart even while a run (a review, a build) is in progress; without it, restart names the runs and stops
  hydra watchdog <platform>            Single watchdog tick
  hydra preflight <platform>           Verify deployment is ready

Session management:
  hydra spawn <prompt>                 Spawn a new session
  hydra spawn [options] -- <prompt>    Everything after -- is the prompt, even text starting with "-"
  hydra spawn --specialist <name> --initiator <who> --idempotency-key <key>
                                       Spawn the session for a declared specialist (its kickoff, which it must have, is the prompt; refuses if it is already filled)
  hydra list [--ended [--within <days>]]  List active sessions; --ended adds the sessions that ended (the latest of each thread nobody is in now,
                                       newest first, within 14 days or --within 1-90 days, at most 50: name, thread id, description, when)
  hydra status <name>                  Session details
  hydra kill <name|thread id> [--destroy] [--drop-decisions]  Kill a session; --destroy (or +d) then deletes its Discord thread, permanently; with [threads] allow_destroy it also deletes the thread of a session that has ended. Run from a session, it may kill only what kill_session would let it; with --destroy it also waits while the thread has decisions waiting on the operator, unless --drop-decisions (which needs --destroy)
  hydra relaunch <name>                Relaunch a session by resume, so it loads hydra's tools afresh; its conversation, worktree and thread stay. A session in a turn or owing a reply is relaunched at its next quiet moment. Run from a session, only the spawner may
  hydra disown <name>                  Disown a session: it then answers to the operator alone (no kill, peek or report for the old spawner), through handoffs and revives. Run from a session, only the spawner may
  hydra worktrees                      Each session's worktrees (its own, and ones it made with git worktree add) and whether a kill would remove it: safe, or why it is kept
  hydra peek [name]                    Read-only view of live sessions
  hydra attach <name>                  Attach to a running session's tmux surface
                                       <name>: a session's name or id, a specialist's name, or a thread id
  hydra health                         Daemon diagnostics
  hydra clear-key <key>                Clear a stuck idempotency key
  hydra check-key <key>                Check if an idempotency key exists

Deliver (whisper channel — message to session context, not thread; or, to a Slack conversation, a post in its thread):
  hydra deliver --to <main|specialist:name|thread:id> --message "..." [--revive]
                                       the target says its kind: main, specialist:<name> (declared), thread:<id>.
                                       anything else is exit 8 (no such specialist). A specialist always revives.
  hydra deliver --session <name> --message "..."
  hydra deliver --thread <id> --message "..."
  hydra deliver --specialist <name> --message "..."
  hydra deliver --to slack:[<app>:]<channel id>:<thread root ts> --message "..." | --message-file <path> --idempotency-key <key>
                [--file <path>]... [--bind <main|specialist:name|thread:id>] [--broadcast]
                                       Post one message into that Slack thread, as the app the conversation names (default when it names
                                       none), once per key: the key rides in the message, and one read of the thread finds it, so a retry
                                       posts nothing and gives the link back. The text splits into blocks past 3,000 characters (at most
                                       12,000). Up to 10 --file: a picture (png, jpg, jpeg, gif) shows in the message; any other file (a
                                       csv, an xlsx) is uploaded into the thread first, in order, and if one does not upload the text
                                       is not posted. --broadcast also sends the message to the channel. The ts is the thread's root.
                                       The operator's shell only (a cooperative gate; a session posts with reply); --idempotency-ttl, --queue, --revive and
                                       --conversation are refused. --bind binds the conversation, as hydra conversations bind does, once
                                       the post is in the thread (exit 0 or 2), so replies under it reach that target; a bind it would
                                       refuse refuses the post first. Exit 0: posted (--json data: {"ts","permalink","reused"}, and
                                       "bound"). 2: already delivered, found by its key, with the link. 1: nothing was posted (or, with
                                       --bind, posted but not bound: the error says so, and a retry binds). 75 (deferred):
                                       not confirmed, Slack may have posted it; a retry with the same key finds it (wait a minute to be sure)
  hydra deliver --to slack:[<app>:]<channel id>:<thread root ts> --message "..." | --message-file <path> --idempotency-key <key>
                --at <ISO time with zone> [--not-after <ISO time with zone>]
                                       A held post: Slack posts it into that thread at --at (at most 60 days ahead), as the app, even
                                       while this Mac sleeps or the daemon is down. The key is taken from now: the same key again returns
                                       the held post (exit 2), and asks Slack only after an unclear answer. After its time, each pass checks it: in
                                       the thread → posted; Slack dropped it → posted once by hydra, late; past --not-after → expired,
                                       with an alert, never posted. The operator, or a session into a conversation it answers (as reply);
                                       50 waiting per caller; the text as given, at most 3,000 characters. Exit 0: scheduled. 1: nothing
                                       was scheduled. 75: not confirmed, retry with the key
  hydra deliver --cancel <key>         Cancel a held post you hold (the operator: any): it never posts. It stays listed as cancelled
                                       7 days, its key taken: re-date with a new key. Slack will not cancel within a minute of its time
  hydra deliver --held [--json]        Your held posts (the operator: every one), each {key, state, held_by, channel, thread_ts,
                                       post_at, ts?, late_by?, reason?}; state is scheduled, posted, cancelled, expired or failed,
                                       and a settled one stays listed 7 days. --at, --cancel and --held are the daemon's held command:
                                       a daemon that predates it refuses them (exit 1), and nothing is posted
    --session <name>                   Target session by name (primary)
    --thread <id>                      Target session by thread ID (alternative)
    --specialist <name>                      Target a specialist: its occupant, spawned from the specialist's kickoff if vacant (always queues)
    --message <text>                   Message to deliver (this or --message-file is required)
    --message-file <path>              The message is this file's text, read here
    --initiator <who>                  Who sent this (default: $USER)
    --idempotency-key <key>            Prevent duplicate delivery (optional to a session, remembered 15m; required to a Slack conversation)
    --idempotency-ttl <dur>            How long the key is remembered: 1m to 7d, e.g. 24h (default 15m)
    --queue                            Queue if bridge disconnected (default: fail)
    --conversation <key>               With --to specialist:<name> that runs per-conversation sessions: that conversation's own
                                       session, opened for it (a fresh thread in the specialist's home_place) if it has none
    --session-name <name>              With --conversation: the name that session opens under, if it is new (then -2, -3… if
                                       taken); a schedule's session_name sends it
    --revive                           With --to thread:<id> or --thread: a dead session is revived in its thread first
                                       (resume, else fork, else a fresh one that reads the thread); the message queues for it.
  Exit codes: 2 already delivered with this key · 3 gone or refused · 4 running but unreachable · 5 deferred (booting,
  host unreachable, busy, or a retryable engine rejection; stuck on a dialog is a failure) · 6 starting failed or backing off, died during delivery, or outcome unknown · 7 a delivery with this key is in flight (deferred) · 8 no such specialist
  --json adds "result" (done, deferred or failed) and exits 0 whenever the daemon answers (no answer: exit 1, no JSON). Every code and word: docs/reference.md, "Exit codes and result words"

Config:
  hydra migrate [<platform>] [--operator <user id>] [--dry-run]   write <state>/hydra.toml once from access.json (people, channels, settings), specialists.json and slack-watch.json,
                                       keeping each file it changes or retires as *.migrated; --dry-run prints it and writes
                                       nothing. Stop the daemon first; an interrupted run is finished by running it again

  hydra progress <platform>            A session sets its own progress on the Home board from a script: one progress object as JSON on stdin
                                       ({"in_flight","next","needs_you","holder"[,"next_url","act","phase","wait_until","meanwhile","overview"]}, as the set_progress tool takes it), applied for the session
                                       whose HYDRA_SESSION_ID and HYDRA_SESSION_TOKEN the shell holds (a script it runs inherits them). Posts
                                       nothing and answers no one. Exit 0 set · 1 refused (reason on stderr, old progress kept; also an overview refused whole: the rest stored, the last overview kept; a restricted or
                                       write-confined session cannot reach the daemon) · 75 the daemon did not answer: not confirmed, send it again on the next write
  hydra config check [<platform>]      load hydra.toml as the daemon would; print errors and warnings
  hydra config propose --why "<reason>" [--file <rules file> [--cites <id,...>]] [--replaces <id>] <file | ->
                                       propose a whole new hydra.toml, or with --file one of its [operator_rules] files (--cites:
                                       the decision misses it answers): the operator gets its diff with Approve/Reject buttons,
                                       and only an operator's click writes it (a backup is kept). --replaces: void your own
                                       waiting proposal once this one reaches the operator
  hydra config void <id>               a session takes back a proposal it made that still waits: the operator's card loses its
                                       buttons and says so; nothing is written. Needs the session's token (run from its shell)
  hydra config add <fragment.toml> [--dry-run]
                                       add a fragment's [specialists.<id>], [schedules.<id>] and [[rules]] to hydra.toml while the daemon runs:
                                       new tables are appended, identical ones are already there, a changed one is refused
  hydra people add <id> <address> [--role <r>]... [--name <n>] [--dry-run]
                                       add a person to hydra.toml's roster (appended; written only if it loads)
  hydra slack manifest [<app>]         print a Slack app's manifest: name and description from hydra.toml ([slack.apps.<app>]),
                                       scopes and events from what hydra uses. <app> may be
                                       left out when there is one app. Paste it at api.slack.com/apps → Create New App → From a
                                       manifest, install the app, and put its tokens in the variables the app names
                                       (bot_token_env, socket_token_env, operator_token_env)

Specialists (named addresses that refill themselves):
  hydra specialist set <name> [--channel <id>] [--thread <id>] [--kickoff <text> | --kickoff-file <path>] [--model <id>] [--idle <30m|4h|1d>]
                                       a new specialist needs --channel (its first session opens a thread there) or --thread;
                                       a name needs a letter (an all-digit one reads as a thread id);
                                       once hydra.toml declares specialists, recipes live there and set takes only --thread
  hydra specialist show <name> | list | rm <name>   (rm: without hydra.toml only)
  hydra [--state-dir <dir>] specialist browser <name> [--server <name>] [--trust-existing] [--dry-run]   open a write-confined specialist's browser profile to log it in (run before its first session; --dry-run only prints the plan, and a session may run it)

Routing (hydra.toml):
  hydra route --person <person:id|address|stranger> --place <place> [--app <app:id>] [--heard-by <app:id,app:id>] [--mentioned <app:id,app:id>] [--bound <specialist> [--bound-app <app:id>]]
                                       What a new message there would do: every candidate, and why the winner won.
                                       --app is the app this check runs for, the one that heard the message (default: the app
                                       named "default"). --heard-by adds the other apps in the channel. --mentioned lists the
                                       apps the text tags, first tag first. --bound-app is the app the bound conversation is bound through.
  hydra conversations [list]           Conversations (one per app, channel and thread), the specialist each is bound to, and health
  hydra conversations bind <conversation> <target> [--why <reason>]
                                       Bind or move a conversation to main, specialist:<name> or thread:<id>, named as list prints it
                                       (slack:<channel id>:<thread ts>; slack:<app>:… through an app other than default).
                                       To thread:<id>, the notice (session, its link, the reason, the conversation's permalink) goes to that
                                       session's own thread; nothing is posted in the Slack thread
  hydra conversations unbind <conversation>
  hydra post --as app:<id> --to slack:<channel id>:<thread root ts> --key <key> --text-file <path> [--file <image>]... [--json]
                                       Deprecated: hydra deliver --to slack:<app>:<channel id>:<thread root ts> --idempotency-key <key>
                                       --message-file <path> does the same. Kept for one release with its flags, output and exit codes:
                                       0 the message is in the thread, posted now or found by its key (--json prints
                                       {"ts","permalink","reused"}); 1 nothing was posted; 75 not confirmed
  hydra [--state-dir <dir>] events [--kind route|bind|unbind] [--since <dur>] [--conversation <id>] [--by <actor>] [--to <place>] [--limit <n>] [--json]
                                       What the daemon decided, from its event stream (<state dir>/events/<day>.jsonl): where messages were
                                       delivered (or that a tag found no one), binds and unbinds with their reasons. Slack routing only for now.
                                       Never message text. --since takes 90m, 12h or 7d. --by keeps the events one actor made (hydra: what it did
                                       itself). --to keeps those that went to one place. --conversation slack:C..:ts also finds it through any app.
                                       --limit keeps the newest n, still oldest first. --json prints one JSON event per line
  hydra [--state-dir <dir>] progress-log [--since <dur|ISO>] [--session <name>] [--key <key>] [--holder <who>] [--limit <n>] [--json]
                                       What changed in sessions' progress (<state dir>/progress/<day>.jsonl, mode 0600; retained by [events] keep_days).
                                       --since takes a duration (90m, 12h, 7d) or an ISO 8601 date-time; --key also matches builder turns following that item;
                                       --holder matches either side (including answered "you" turns); --limit keeps newest n, oldest first; --json prints JSONL

Platform: slack | discord (required for lifecycle commands)

Spawn options:
  --initiator <name>                   Who triggered this spawn (required)
  --idempotency-key <key>              Prevent duplicate spawns (required)
  --model <id|alias>                   Model ID or alias (see below)
  --channel <id>                       Target channel for the spawned thread
  --message <id>                       Create thread on this message (requires --channel)
  --read-thread [limit] [thread-id]    Read thread history first (default: 50 msgs from --channel, max 200)
  --quiet                              Suppress spawn announcement in chat
  --ephemeral                          Auto-kill on [done], skip death visuals
  --idle-ttl <dur>                     With --ephemeral: how long with no message in the thread before nudge-then-reap (default 30m, max 7d; e.g. 4d)
  --force-cleanup                      Remove worktree + branch on kill even with uncommitted/unpushed work (unpushed commits become unreachable)

Model aliases:
${ENGINE_ALIAS_ENTRIES.map(({ alias, model, label }) => `  ${alias.padEnd(16)} → ${model} (${label})`).join('\n')}

Global options:
  --daemon <name>                      Target a specific daemon (else CHAT_PLATFORM picks among several)
  --state-dir <dir>                    Target the daemon (and jobs state) in this state dir: a worktree or test daemon. Beats a platform's default dir (config check, preflight, migrate take it with a platform); up, down, restart, watchdog, install and uninstall refuse it
  --json                               Output raw JSON
  -h, --help                           Show this help
`

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  // `--` ends the options: what follows is data (a prompt that starts with "-", say), never a flag.
  const end = args.indexOf('--')
  const options = end < 0 ? args : args.slice(0, end)
  if (args.length === 0 || options.includes('-h') || options.includes('--help')) {
    console.log(USAGE)
    process.exit(0)
  }

  let daemonName: string | undefined
  let stateDirOpt: string | undefined   // a daemon's address by its state dir: <dir>/daemon.sock
  let json = false
  const filtered: string[] = []

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') {
      filtered.push(...args.slice(i))
      break
    } else if (args[i] === '--daemon' && i + 1 < args.length) {
      daemonName = args[++i]
    } else if (args[i] === '--state-dir' && i + 1 < args.length) {
      const given = args[++i]
      stateDirOpt = given ? resolve(given) : given   // absolute once, so every command that reads it (the socket, jobs, resolveConfig) agrees; an empty value stays unset
    } else if (args[i] === '--json') {
      json = true
    } else {
      filtered.push(args[i])
    }
  }

  const command = filtered[0]

  if (daemonName && stateDirOpt) {
    console.error('error: --daemon and --state-dir both name a daemon; use one')
    process.exit(1)
  }

  const schedulesCmd = command === 'schedules' || command === 'jobs'   // `jobs`: the old name, kept for one release
  if (schedulesCmd && daemonName) {
    console.error(`error: schedules commands take --state-dir <dir>, not --daemon (a schedule's state lives in the daemon's state dir)`)
    process.exit(1)
  }

  if (schedulesCmd) {
    const [, sub, platform, name] = filtered
    if (sub === 'attempt') {
      // Started by the daemon's clock, detached; not for direct use.
      const o = parseAttemptArgs(args)
      if (!o) { console.error('usage: hydra --state-dir <dir> jobs attempt <platform> <name> --dispatch <id> --nonce <n> --slot <label> [--manual]'); process.exit(64) }
      try { await jobsAttempt(o) } catch (err) { console.error(`attempt error: ${err instanceof Error ? err.stack : err}`); process.exit(1) }
      process.exit(0)
    }
    if (sub === 'launchd-run') {
      // Run by a launchd-runner job's plist at each slot; not for direct use.
      if (!platform || !isPlatform(platform) || !name) { console.error('usage: hydra [--state-dir <dir>] jobs launchd-run <platform> <name>'); process.exit(64) }
      process.exit(await jobsLaunchdRun(platform, name, stateDirOpt ?? resolveConfig(platform).stateDir))
    }
    const named = sub === 'run' || sub === 'mark-done'
    if (!['list', 'sync', 'run', 'mark-done'].includes(sub) || !platform || !isPlatform(platform) || (named && (!name || name.startsWith('-')))) {
      console.error(`usage: hydra [--state-dir <dir>] ${command} list|sync <platform>   |   hydra [--state-dir <dir>] ${command} run|mark-done <platform> <name>`)
      process.exit(1)
    }
    try {
      if (sub === 'list') jobsList(platform, stateDirOpt)
      else if (sub === 'sync') process.exit(await jobsSync(platform, stateDirOpt))
      else if (sub === 'mark-done') process.exit(await jobsMarkDone(platform, name, stateDirOpt))
      else process.exit(await jobsRun(platform, name, stateDirOpt))
    } catch (err) {
      console.error(`error: ${err instanceof Error ? err.message : err}`)
      process.exit(1)
    }
    process.exit(0)
  }

  if (command === 'config') {
    const [, sub, platform] = filtered
    if (sub === 'add') {
      if (daemonName) { console.error('error: config add takes --state-dir <dir>, not --daemon'); process.exit(1) }
      process.exit(configAddCommand(filtered.slice(2), stateDirOpt))
    }
    if (sub === 'propose') process.exit(await configProposeCommand(filtered.slice(2), () => stateDirOpt ? join(stateDirOpt, 'daemon.sock') : resolveSocket(daemonName)))
    if (sub === 'void') process.exit(await configVoidCommand(filtered.slice(2), () => stateDirOpt ? join(stateDirOpt, 'daemon.sock') : resolveSocket(daemonName)))
    if (sub !== 'check') { console.error('usage: hydra [--state-dir <dir>] config check [<platform>] | config add <fragment.toml> [--dry-run] | config propose --why "<reason>" [--file <rules file> [--cites <id,...>]] [--replaces <id>] <file | -> | config void <id>'); process.exit(1) }
    process.exit(configCheckCommand(platform, stateDirOpt))
  }

  // `progress <platform>` names its daemon itself; a daemon that is down is its exit 75, not a usage error, so it does not take resolveSocket's exit.
  if (command === 'progress') {
    if (daemonName) { console.error(`error: progress takes the platform (hydra progress <${GATEWAY_PLATFORMS.join('|')}>), not --daemon`); process.exit(1) }
    process.exit(await progressCommand(filtered.slice(1), () => stateDirOpt ? join(stateDirOpt, 'daemon.sock') : pickSocket(discoverSockets(), filtered[1], process.env.CHAT_PLATFORM)))
  }

  // `specialist browser` reads hydra.toml and opens a browser on this machine: no daemon is asked.
  if (command === 'specialist' && filtered[1] === 'browser') {
    if (daemonName) { console.error('error: specialist browser takes --state-dir <dir>, not --daemon'); process.exit(1) }
    process.exit(await browserMain(filtered.slice(2), stateDirOpt))
  }

  // The far side of an SSH host call: stdin in, one answer line out. Loaded here and not at the top: it reaches infra/config.ts, which refuses to load without the
  // platform's token, and no other command may need one.
  if (command === 'host') {
    process.exit(await (await import('./host-cli.js')).hostCommand(filtered.slice(1)))
  }

  if (command === 'people') {
    if (daemonName) { console.error('error: people takes --state-dir <dir>, not --daemon'); process.exit(1) }
    process.exit(peopleCommand(filtered.slice(1), stateDirOpt))
  }

  if (command === 'events') {
    if (daemonName) { console.error('error: events takes --state-dir <dir>, not --daemon'); process.exit(1) }
    process.exit(eventsCommand(filtered.slice(1), stateDirOpt, json))
  }

  if (command === 'progress-log') {
    if (daemonName) { console.error('error: progress-log takes --state-dir <dir>, not --daemon'); process.exit(1) }
    process.exit(progressLogCommand(filtered.slice(1), stateDirOpt, json))
  }

  if (command === 'slack') {
    if (daemonName) { console.error('error: slack takes --state-dir <dir>, not --daemon'); process.exit(1) }
    process.exit(slackCommand(filtered.slice(1), stateDirOpt))
  }

  if (command === 'init') {
    const named = filtered[1] && !filtered[1].startsWith('-') ? filtered[1] : undefined
    const platform = named ?? 'selected' // Label for the errors below, before we can ask which daemon.
    if (stateDirOpt) {
      console.error(`error: init acts on the ${platform} daemon's default state dir and watchdog, so --state-dir cannot apply to it`)
      process.exit(1)
    }
    if (daemonName) {
      console.error(`error: init acts on the ${platform} daemon's default state dir and watchdog, so --daemon cannot apply to it`)
      process.exit(1)
    }
    const initOpts: InitOptions = {}
    const seen = new Set<string>()
    const flags = new Map<string, keyof InitOptions>([
      ['--name', 'name'], ['--cwd', 'cwd'], ['--config-dir', 'configDir'], ['--operator', 'operator'],
    ])
    for (let i = named ? 2 : 1; i < filtered.length; i++) {
      const flag = filtered[i]
      const key = flags.get(flag)
      if (!key) { console.error(`error: unknown option "${flag}"`); process.exit(1) }
      if (seen.has(flag)) { console.error(`error: ${flag} may only be given once`); process.exit(1) }
      const val = filtered[++i]
      if (!val || val.startsWith('-')) { console.error(`error: ${flag} requires a value`); process.exit(1) }
      seen.add(flag)
      initOpts[key] = val
    }
    const choice = named ?? (process.stdin.isTTY ? await promptPlatform() : undefined)
    if (choice !== 'discord' && choice !== 'slack') {
      console.error('error: platform must be discord or slack (e.g. hydra init discord)')
      process.exit(1)
    }
    process.exit(await initPlatform(choice, initOpts))
  }

  if (command === 'migrate') {
    if (daemonName) { console.error('error: migrate takes --state-dir <dir> or a platform, not --daemon'); process.exit(1) }
    const at = filtered.indexOf('--operator')
    const operator = at >= 0 ? filtered[at + 1] : undefined
    if (filtered.indexOf('--operator', at + 1) >= 0) { console.error('error: --operator is given once: one operator'); process.exit(1) }
    if (at >= 0 && (!operator || operator.startsWith('-'))) { console.error('error: --operator takes your user id on the platform'); process.exit(1) }
    const platform = filtered.slice(1).filter((a, i) => !a.startsWith('-') && filtered[i] !== '--operator')[0]
    process.exit(await migrateCommand({ platform, stateDir: stateDirOpt, dryRun: filtered.includes('--dry-run'), ...(operator !== undefined && { operator }) }))
  }

  // Lifecycle commands
  if (['install', 'uninstall', 'up', 'down', 'restart', 'watchdog', 'preflight'].includes(command)) {
    const platform = filtered[1]
    if (!platform) {
      console.error('error: platform is required (e.g. discord, slack)')
      process.exit(1)
    }
    // With --state-dir these would still act on the live daemon.
    if (stateDirOpt && command !== 'preflight') {
      console.error(`error: ${command} acts on the ${platform} daemon's tmux sessions and watchdog, which are named by platform and not by state dir, so --state-dir cannot apply to it (only preflight takes it here)`)
      process.exit(1)
    }
    // Linux uses this name in systemd unit filenames and systemctl arguments.
    if (process.platform === 'linux' && !isPlatform(platform)) {
      console.error(`error: invalid platform: ${platform}`)
      process.exit(1)
    }
    switch (command) {
      case 'install': {
        const installOpts: InstallOpts = {}
        for (let i = 2; i < filtered.length; i++) {
          if (filtered[i] === '--cwd' && i + 1 < filtered.length) {
            installOpts.cwd = filtered[++i]
          } else if (filtered[i] === '--config-dir' && i + 1 < filtered.length) {
            installOpts.configDir = filtered[++i]
          }
        }
        await lifecycleInstall(platform, installOpts)
        break
      }
      case 'uninstall': lifecycleUninstall(platform); break
      case 'up': await lifecycleUp(platform); break
      case 'down': await lifecycleDown(platform); break
      case 'restart': await lifecycleRestart(platform, { validate: !filtered.includes('--fast'), dryRun: filtered.includes('--dry-run'), force: filtered.includes('--force') }); break
      case 'watchdog': await lifecycleWatchdog(platform); break
      case 'preflight': await lifecyclePreflight(platform, stateDirOpt); break
    }
    process.exit(0)
  }

  // Lazy: resolved on first actual use, so a command's own argument validation runs first.
  let resolvedSocketPath: string | undefined
  const socketPath = () => resolvedSocketPath ??= stateDirOpt ? join(stateDirOpt, 'daemon.sock') : resolveSocket(daemonName)

  switch (command) {
    case 'spawn': {
      let idempotencyKey: string | undefined
      let initiator: string | undefined
      let channel: string | undefined
      let message: string | undefined
      let quiet = false
      let ephemeral = false
      let idleTtl: string | undefined
      let forceWorktreeCleanup = false
      let readThreadLimit = 0  // 0 = disabled
      let model: string | undefined
      let specialist: string | undefined
      const promptParts: string[] = []

      for (let i = 1; i < filtered.length; i++) {
        if (filtered[i] === '--') {
          promptParts.push(...filtered.slice(i + 1))
          break
        } else if (filtered[i] === '--idempotency-key' && i + 1 < filtered.length) {
          idempotencyKey = filtered[++i]
        } else if (filtered[i] === '--initiator' && i + 1 < filtered.length) {
          initiator = filtered[++i]
        } else if (filtered[i] === '--channel' && i + 1 < filtered.length) {
          channel = filtered[++i]
        } else if (filtered[i] === '--message' && i + 1 < filtered.length) {
          message = filtered[++i]
        } else if (filtered[i] === '--quiet') {
          quiet = true
        } else if (filtered[i] === '--ephemeral') {
          ephemeral = true
        } else if (filtered[i] === '--idle-ttl') {
          if (i + 1 >= filtered.length) {
            console.error('error: --idle-ttl needs a duration, e.g. 90m, 12h or 4d')
            process.exit(1)
          }
          idleTtl = filtered[++i]
        } else if (filtered[i] === '--force-cleanup') {
          forceWorktreeCleanup = true
        } else if (filtered[i] === '--read-thread') {
          readThreadLimit = 50  // default
          // peek at next arg — if it's a number, use it as the limit
          if (i + 1 < filtered.length && /^\d+$/.test(filtered[i + 1])) {
            readThreadLimit = Math.min(parseInt(filtered[++i], 10), 200)
          }
        } else if (filtered[i] === '--model' && i + 1 < filtered.length) {
          model = filtered[++i]
        } else if (filtered[i] === '--specialist') {
          if (i + 1 >= filtered.length) {
            console.error('error: --specialist needs a name')
            process.exit(1)
          }
          specialist = filtered[++i]
        } else if (filtered[i].startsWith('--')) {
          console.error(`error: unknown flag ${filtered[i]}`)
          process.exit(1)
        } else {
          promptParts.push(filtered[i])
        }
      }

      let prompt = promptParts.join(' ')
      if (specialist && (prompt || readThreadLimit > 0)) {
        console.error("error: --specialist uses the specialist's own kickoff as the prompt; drop the prompt and --read-thread")
        process.exit(1)
      }
      if (specialist) {
        const owned = Object.entries({ '--channel': channel, '--message': message, '--model': model, '--ephemeral': ephemeral || undefined, '--idle-ttl': idleTtl, '--force-cleanup': forceWorktreeCleanup || undefined })
          .filter(([, v]) => v !== undefined).map(([k]) => k)
        if (owned.length) {
          console.error(`error: --specialist takes its channel and model from the declaration; remove ${owned.join(', ')}`)
          process.exit(1)
        }
      }
      if (!prompt && !specialist) {
        console.error('error: prompt is required')
        process.exit(1)
      }
      const missing = [!idempotencyKey && '--idempotency-key <key>', !initiator && '--initiator <who>'].filter(Boolean)
      if (missing.length) {
        console.error(`error: ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} required`)
        process.exit(1)
      }
      if (message && !channel) {
        console.error('error: --message requires --channel')
        process.exit(1)
      }
      if (readThreadLimit > 0 && !channel) {
        console.error('error: --read-thread requires --channel (the thread/channel to read)')
        process.exit(1)
      }
      if (readThreadLimit > 0 && channel) {
        prompt = `Read the recent history in this channel for context: fetch_messages(chat_id="${channel}", limit=${readThreadLimit}). Then continue with the task below.\n\n${prompt}`
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli',
        command: 'spawn',
        id: randomUUID(),
        params: { ...(specialist ? { specialist } : { prompt }), idempotencyKey, initiator, model, ...(channel && { channel }), ...(message && { message }), ...(quiet && { quiet }), ...(ephemeral && { ephemeral }), ...(idleTtl !== undefined && { idleTtl }), ...(forceWorktreeCleanup && { forceWorktreeCleanup }) },
      }, specialist ? SPAWNING_REQUEST_TIMEOUT_MS : undefined)
      printResponse(response, json)
      break
    }

    case 'list': {
      const rest = filtered.slice(1)
      const ended = rest.includes('--ended')
      const w = rest.indexOf('--within')
      const within = w >= 0 ? Number(rest[w + 1]) : undefined
      const stray = rest.filter((a, i) => a !== '--ended' && a !== '--within' && !(w >= 0 && i === w + 1))
      if (stray.length || (w >= 0 && (!ended || !Number.isInteger(within)))) {
        console.error('error: usage: hydra list [--ended [--within <days>]]')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'list', id: randomUUID(), params: { ...(ended && { ended: true }), ...(within !== undefined && { withinDays: within }) },
      })
      printResponse(response, json)
      break
    }

    case 'status': {
      const name = filtered[1]
      if (!name) {
        console.error('error: session name required')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'status', id: randomUUID(), params: { name },
      })
      printResponse(response, json)
      break
    }

    case 'kill': {
      const parsed = parseKillArgs(filtered.slice(1))
      if ('error' in parsed) {
        console.error(`error: ${parsed.error}`)
        process.exit(1)
      }
      const { name, destroy, dropDecisions } = parsed
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'kill', id: randomUUID(), params: { name, ...(destroy && { destroy }), ...(dropDecisions && { dropDecisions }) },
      })
      printResponse(response, json)
      break
    }

    case 'relaunch': {
      const name = filtered[1]
      if (!name) {
        console.error('error: session name required')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'relaunch', id: randomUUID(), params: { name },
      })
      printResponse(response, json)
      break
    }

    case 'disown': {
      const name = filtered[1]
      if (!name) {
        console.error('error: session name required')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'disown', id: randomUUID(), params: { name },
      })
      printResponse(response, json)
      break
    }

    case 'health': {
      let response: CLIResponse
      try {
        response = await sendRequest(socketPath(), { type: 'cli', command: 'health', id: randomUUID(), params: {} })
      } catch (err) {
        // Why the daemon isn't up, checked now (a refusal recorded earlier may be fixed since).
        const dir = stateDirOpt || !daemonName ? stateDirOpt ?? resolveConfig().stateDir : undefined
        const refused = dir ? bootRefusal(dir) : undefined
        console.error(`error: daemon not reachable: ${err instanceof Error ? err.message : err}`)
        if (refused) console.error(`the daemon is ${refused}`)
        else if (dir && readBootRefusal(dir)) console.error('it refused to start earlier, but the cause is fixed now: start it (hydra up)')
        process.exit(1)
      }
      printResponse(response, json)
      break
    }

    case 'clear-key': {
      const key = filtered[1]
      if (!key) {
        console.error('error: idempotency key required')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'clear-key', id: randomUUID(), params: { key },
      })
      printResponse(response, json)
      break
    }

    case 'check-key': {
      const key = filtered[1]
      if (!key) {
        console.error('error: idempotency key required')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'check-key', id: randomUUID(), params: { key },
      })
      printResponse(response, json)
      break
    }

    case 'deliver': {
      process.exit(await deliverCommand(filtered.slice(1), socketPath(), json))
    }

    case 'specialist': {
      const [action, name] = [filtered[1], filtered[2]]
      if (!['set', 'show', 'rm', 'list'].includes(action ?? '')) {
        console.error('error: usage: hydra specialist set|show|rm|list|browser <name> [flags]')
        process.exit(1)
      }
      const flags: Record<string, string> = {}
      for (let i = 3; i < filtered.length; i++) {
        const f = filtered[i]
        if (!['--thread', '--channel', '--kickoff', '--kickoff-file', '--model', '--idle'].includes(f) || i + 1 >= filtered.length) {
          console.error(`error: unknown or incomplete flag ${f}`)
          process.exit(1)
        }
        flags[f.slice(2)] = filtered[++i]
      }
      // set and rm wait on the specialist's lock, which a refill in flight holds for as long as a spawn takes.
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'specialist', id: randomUUID(),
        params: {
          action, ...(name && { name }),
          ...(flags.thread && { thread: flags.thread }),
          ...(flags.channel && { channel: flags.channel }),
          ...(flags.kickoff && { kickoff: flags.kickoff }),
          // The daemon reads the file, so it must see a path that means the same there.
          ...(flags['kickoff-file'] && { kickoffFile: resolve(flags['kickoff-file']) }),
          ...(flags.model && { model: flags.model }),
          ...(flags.idle && { idle: flags.idle }),
        },
      }, action === 'set' || action === 'rm' ? SPAWNING_REQUEST_TIMEOUT_MS : undefined)
      printResponse(response, json)
      break
    }

    case 'conversations': {
      // `--why <text>`: on a bind, the reason the notice in the bound session's own thread gives (never posted in the Slack thread).
      const w = filtered.indexOf('--why')
      const why = w > 0 ? filtered[w + 1] : undefined
      const positional = w > 0 ? [...filtered.slice(0, w), ...filtered.slice(w + 2)] : filtered
      const [action = 'list', conversation, to] = [positional[1], positional[2], positional[3]]
      if (!['list', 'bind', 'unbind'].includes(action) || (action === 'bind' && (!conversation || !to)) || (action === 'unbind' && !conversation) || (w > 0 && (action !== 'bind' || !why?.trim()))) {
        console.error('error: usage: hydra conversations [list] | bind <conversation> <target> [--why <reason>] | unbind <conversation>')
        process.exit(1)
      }
      // A bind to a session's thread waits for its notice to post in Slack (and, where the bot is not in the channel, in the operator's DM).
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'conversations', id: randomUUID(),
        params: { action, ...(conversation && { conversation }), ...(to && { to }), ...(why && { why }) },
      }, action === 'bind' ? BIND_REQUEST_TIMEOUT_MS : undefined)
      printResponse(response, json)
      break
    }

    case 'post': {
      process.exit(await postCommand(filtered.slice(1), socketPath(), json))
    }

    case 'web': {
      const web = resolveConfig('web', stateDirOpt)
      if (filtered[1] === 'phone') process.exit(await webPhone(webAllowed(web)) ? 0 : 1)
      if (filtered[1] !== 'key') { console.error('usage: hydra web phone | hydra web key [--set]'); process.exit(64) }
      if (filtered.includes('--set')) process.exit(await setWebKey(web.stateDir, await Bun.stdin.text()) ? 0 : 1)
      // Its private half belongs on no screen and in no log.
      if (process.stdout.isTTY) { console.error('This prints a private key, so it only goes into a pipe: hydra web key | ssh <other> hydra web key --set'); process.exit(64) }
      const key = webKey(web.stateDir)
      if (!key) { console.error('No key yet: it is made when the web hydra first starts with tailscale_login set.'); process.exit(1) }
      console.log(key)
      process.exit(0)
    }

    case 'route': {
      const flags = routeFlags(filtered)
      if (!flags.params.person || !flags.params.place) {
        console.error(`error: ${ROUTE_USAGE}`)
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), { type: 'cli', command: 'route', id: randomUUID(), params: flags.params })
      if (!json && response.ok) { console.log((response.data as { report: string }).report); break }
      printResponse(response, json)
      break
    }

    case 'worktrees': {
      const response = await sendRequest(socketPath(), { type: 'cli', command: 'worktrees', id: randomUUID(), params: {} })
      if (!json && response.ok) { console.log((response.data as { report: string }).report); break }
      printResponse(response, json)
      break
    }

    case 'peek': {
      await peek(filtered.slice(1), daemonName)
      break
    }

    case 'attach': {
      const name = filtered[1]
      if (!name) {
        console.error('error: session name required. Usage: hydra attach <name>')
        process.exit(1)
      }
      const response = await sendRequest(socketPath(), {
        type: 'cli', command: 'status', id: randomUUID(), params: { name, attach: true },
      })
      if (!response.ok) {
        console.error(`error: ${response.error}`)
        process.exit(typeof response.exitCode === 'number' ? response.exitCode : 1)
      }
      const { attachTarget: target, attachVia: via } = (response.data ?? {}) as { attachTarget?: string | null; attachVia?: string }
      if (!target) {
        console.error(`error: session "${name}" has no attachable surface — is it still running?`)
        process.exit(1)
      }
      const [bin, ...args] = via ? attachArgv(via, target) : ['tmux', 'attach', '-t', target]
      process.exit(spawnSync(bin!, args, { stdio: 'inherit' }).status ?? 1)
    }

    default:
      console.error(`error: unknown command "${command}"`)
      console.error(USAGE)
      process.exit(1)
  }
}

main().catch(err => {
  console.error(`fatal: ${err.message}`)
  process.exit(1)
})
