<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/logos/minimal/lockups/hydra-horizontal-on-dark.svg">
  <img src="brand/logos/minimal/lockups/hydra-horizontal-on-light.svg" alt="Hydra" width="300">
</picture>
</h1>

Talk to many Claude Code/Codex/AGY sessions from Slack or Discord. Each session gets its own thread and its own tmux window, so you can read it in chat or attach to the terminal.

**Example.** In your main thread: `spawn: fix the 5 easiest tech-debt tickets`. Hydra opens a session in its own thread (otter, pixel, maple...). It can spawn more sessions for the tickets, each in its own thread, and they report back when done. `spawn-wt:` gives a session its own git worktree. To see what one is really doing: `tmux attach -t <name>`.

**Why not sub-agents?** A sub-agent hides inside one session. Here every session has a thread you can read, interrupt and steer, and sessions message each other.

- Commands: `spawn:`, `kill:`, `review <PR>` (a builder and an adversarial reviewer talk in a thread), `help` lists the rest. Session names are just unique IDs: a new session gets the catalog name used least recently (one never used first), and `session-<hex>` only when every name is held by a live session.
- Setup: see [Quick Start](#quick-start), then [Discord](docs/discord.md) or [Slack](docs/slack.md).
- How it fits together: [a walkthrough of one project](docs/walkthrough.md), with a PM session, implementers and the team's channel.

## Architecture

```
┌─────────────┐     ┌─────────────┐
│  Discord    │     │   Slack     │
│  Gateway    │     │  Gateway    │
│ (discord.js)│     │(@slack/bolt)│
└──────┬──────┘     └──────┬──────┘
       │                   │
       └────────┬──────────┘
                │
       ┌────────▼────────┐
       │     Daemon      │     Single process per platform.
       │  (daemon.ts)    │     Holds gateway connection,
       │                 │     routes messages, manages
       │  unix socket    │     sessions and access control.
       └────────┬────────┘
                │  newline-delimited JSON
       ┌────────▼────────┐
       │    Bridge       │     Thin MCP relay. One per
       │  (bridge.ts)    │     Claude session. Platform-
       │                 │     agnostic — doesn't import
       │  stdio ↔ socket │     any chat SDK.
       └────────┬────────┘
                │  MCP (stdio)
       ┌────────▼────────┐
       │   Claude Code   │     Full Claude with tools,
       │                 │     memory, file access, etc.
       └─────────────────┘
```

**Key design decisions:**
- **One gateway connection per platform.** Prevents token race conditions (Discord) and simplifies state.
- **Daemon ↔ Bridge separation.** The daemon is long-lived; Claude sessions come and go. The bridge reconnects automatically.
- **Platform selection via env var.** Set `CHAT_PLATFORM=discord` or `CHAT_PLATFORM=slack`. Default: `discord`.
- **Simultaneous platforms.** Run two daemons on different state dirs for Discord + Slack at the same time, or attach Slack workspaces to an existing daemon via the [Slack connector](docs/slack.md).

## Prerequisites

- [Bun](https://bun.sh), the version `.tool-versions` pins — `asdf install`, or any install of that version. The daemon runs it whatever bun starts the CLI, and falls back to the bun on PATH, with a warning, when it is missing.
- [tmux](https://github.com/tmux/tmux) — Linux requires 3.2 or later for per-session `PATH` (`tmux -V` to check). On macOS, use `brew install tmux`.
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) with channels support (2.1.80 or later). Keep it current for compatibility with the plugin marketplace.

## Quick Start

For a first install, run `make init` from the repo root to do steps 1 and 2 below, then continue at step 3. The wizard asks which platform to set up on a terminal. To skip that question, run `make init PLATFORM=discord` or `make init PLATFORM=slack`.

If Bun is missing or `bun --version` differs from [`.tool-versions`](.tool-versions), `make init` uses [asdf](https://asdf-vm.com/) to install the pinned version. Without asdf, [install that exact Bun version](https://bun.com/docs/installation#installing-older-versions) first. `bun upgrade` installs the latest release, which can differ from the pin.

```bash
# 1. Install dependencies
bun install --frozen-lockfile

# 2. Run the guided setup (Slack: creates the app from a configuration token and installs it; or prints the manifest link.
#    Discord: prints the invite link.
#    verifies tokens live, finds you as operator (Slack: your member ID; Discord: DM code or ID), writes .env + hydra.toml,
#    installs the bridge plugin and CLI, checks the setup and configures the watchdog where available)
bun cli/hydra.ts init discord   # or: bun cli/hydra.ts init slack

# 3. If preflight flags Claude login or onboarding, run `claude` once in a terminal.
#    On Linux, fix any ✗ and rerun `bun cli/hydra.ts install discord` (or `install slack`).
#    (optional: a fallback token for when that login lapses, docs/claude-token.md)

# 4. If setup reports manual startup or you previously stopped Hydra:
hydra up discord                # or: hydra up slack
```

Manual setup without the wizard: see [Discord](docs/discord.md) or [Slack](docs/slack.md). Set the operator before installing the watchdog.

### Linux startup

Use the same `init` command on Linux. With a working systemd user manager, Hydra enables a user timer after preflight passes. The timer starts the daemon automatically, checks it every two minutes, and starts again at login. Check it with `systemctl --user status hydra-watchdog-slack.timer` (substitute `discord` as needed).

**Headless hosts:** Without linger, the user manager and its Hydra sessions can stop when the last login ends. For startup at boot and continued operation after logout, run `loginctl enable-linger "$(id -un)"` (may require administrator approval). This affects all your user services. Hydra checks the setting during installation and leaves it unchanged.

`hydra down slack` disables the timer until `hydra up slack` or another install. If systemd is unreachable, `down` still stops local sessions, but the timer may restart them. Retry from a login where `systemctl --user` works. `hydra uninstall slack` removes the unit files only after systemd stops the watchdog.

Without a user manager, start Hydra manually with `hydra up slack`. The CLI lives in `~/.local/bin`; add that directory to your shell's `PATH` if needed. On macOS the watchdog uses launchd.

If setup already wrote `.env` and `hydra.toml`, run `bun cli/hydra.ts install slack` from the checkout to finish with your saved credentials. This also works after an older installer stopped at `launchctl`. If `hydra preflight slack` finds an old `claude`, update it or put a compatible version first on `PATH`, then rerun `install`.

The systemd timer runs only the watchdog. For [schedules](docs/schedules.md) while Hydra is running, use `runner = "daemon"` on Linux. The default `launchd` runner requires macOS.

## Platform Setup

- **[Discord Setup](docs/discord.md)** — bot creation, token, permissions, first operator
- **[Slack Setup](docs/slack.md)** — the Slack gateway (the operator's chat surface): app manifest, Socket Mode, tokens; and the Slack connector (events routed by hydra.toml)

## Do I need this?

Most setups need only the first row. Add a row when you hit its "Add it when".

| Feature | Add it when | Until then |
|---|---|---|
| Gateway, operator and places (what `hydra init` writes) | always | — |
| [Tag hydra from Slack](docs/slack-connector.md#apps-in-hydra-toml) (`hydra slack connect`) | you want to tag hydra in a Slack channel | talk to it in its own chat |
| [Slack events back on by themselves](docs/slack-connector.md#turning-live-events-back-on) (`hydra slack auto-enable-events`) | Slack switches off your app's live events now and then, and you don't want to switch them on by hand | messages arrive up to 10 minutes late, and hydra asks you to switch them back on |
| [A Hydra app on this Mac](docs/web.md#a-hydra-app-on-this-mac) (`hydra web app`) | you want to open hydra from Spotlight or the Dock, in a window of its own | open its address in a browser |
| [Web app on a phone](#web-app-on-a-phone) (`hydra web phone`) | you want the web app away from this Mac | open it on this Mac |
| [Several hydras in one app](#several-hydras-in-one-app) (`[gateways.web] hydras` and `pages`, `hydra web key`) | you run web hydras on more than one computer and want one app for all | open each at its own address |
| [Remote hosts](#remote-hosts) (`[host_server]`, `[hosts.<name>]`, `hydra host connect`) | you want Claude sessions to run on another machine and show up in this hydra's threads and web app | sessions run on this machine |
| [Move a chat between hydras](docs/web.md#move-a-chat-here) (`hydra move`) | you want a session from one hydra on this computer in another | keep it where it is |
| [Alerts on the phone](#alerts-on-the-phone) | you want to hear that a session needs you without opening the app | open the app and look |
| [Hands-free](#hands-free) (an iPhone Shortcut) | you want to hear what needs you and answer by voice | open the app and look |
| [Voice dictation](#voice-dictation) (`[voice]` in `hydra.toml`) | you want a mic button in the web app to dictate into any draft box | type or use your keyboard's dictation |
| [Checklist](docs/web.md#checklist) ("3 of 6" on a web chat and on Home) | you want to see how much of a session's work is left; nothing to set up | read its replies |
| [Preview](docs/web.md#preview) (beside a web chat) | you want to see the page, plan, drawing, diagram or code a session made | download the file from the chat |
| [Minimize a question](docs/web.md#minimize-a-question) (Hide, or scroll up a web chat) | a question over the message box covers what you want to read first | answer it, or put it off with Later |
| [Groups](docs/web.md#groups) (`[groups.<id>]`, the web app's session list and Home) | you want the sessions in sections by project, fewer to look through | one flat list, starred sessions on top |
| [Web app settings](#web-app-settings) (the gear under the sessions) | you want to rename the web app, pick its icon or give it your own, add a computer, send a test alert, change the default model or restart without a terminal | edit `hydra.toml` and `.env` |
| [Linux watchdog](#linux-startup) (automatic with user systemd) | you want Hydra to recover after a crash | start it with `hydra up <platform>` |
| A teammate in a place's `allow` ([ACCESS.md](ACCESS.md)) | they should drive sessions in that channel | 👍 the bot's "Stranger danger" prompt: that one person, in that one thread (they may still need to tag the bot) |
| A session bound to a thread ([ACCESS.md](ACCESS.md#binding-a-session-to-a-thread)) | a session started elsewhere should follow a channel thread | — |
| Specialists ([specialists.md](docs/specialists.md)) | a standing job with a fixed name (an on-call watcher, a digest), or a bot other people may use with limited powers (they reach it through a connector app and a `[[rules]]` entry) | `spawn:` a session |
| A session's script setting its own progress (`hydra progress`, [reference.md](docs/reference.md#cli)) | a script a session runs (a ledger, a merge helper) changes what the operator should see on /action_items, and waiting for the model to say so leaves the board stale | the session's `reply` or `set_progress` |
| The items API, on trial (`HYDRA_V5_SESSIONS`, [reference.md](docs/reference.md#the-items-api-trial)) | a session carries several things at once, and resending all of them on each reply is slow or goes stale | `progress` with an `overview` |
| Reading what changed in progress over time (`hydra progress-log`, [reference.md](docs/reference.md#cli)) | a session or script asks when a case moved phases, what changed while idle, or how long a turn waited on the operator | polling `hydra list --json` and diffing snapshots |
| Holds (the `hold` tool, or `add_holds` / `lift_holds` on `progress`, [home-board-language.md](docs/home-board-language.md#holds)) | a thread must remember "do not do X until Y" across step changes, handoffs, `/clear`, and ended child threads until someone explicitly lifts it | free-text `Hold:` notes that get dropped when steps change |
| Waits (`wait_for`; `waits` and `cancel wait <id>` in a session's thread, [commands.md](docs/commands.md#a-session-that-waits-for-a-time)) | a session should come back to something later ("check again in 20 minutes"), and you want to see when, or cancel it. On for every session but main, guests and a protocol's private helpers | ask it again yourself |
| `/sessions` or `list sessions` (Discord, [home-board-language.md](docs/home-board-language.md#layouts)) | you want every session and where each is at: the tree and the idle line, shown to you alone | `/action_items` answers what waits on you, on me and on others; any session in trouble is still an item there. On Slack a typed `sessions` still gives the text list; it follows in its own change |
| Item line order (`line` in `[home.<surface>]`, or per module, [home-board-language.md](docs/home-board-language.md#item-lines)) | you want the move, or the wait, first on a board line | key, name, phase, holder, move, wait, builder |
| A feed of what changes (`[feeds.<id>]` in `hydra.toml`, [home-board-language.md](docs/home-board-language.md#feeds)) | you want to see sessions move (an item changing hands, a new next step) in one channel without opening each thread, or in each session's own thread (`place = "own"`); with `style = "handoffs"`, only who holds each case's steps now, when a step changes hands (`size = "small"` for a smaller, quieter drawing) | `/action_items` shows where things stand when you ask |
| A small `/action_items` (`[home.discord] size = "small"` in `hydra.toml`, [home-board-language.md](docs/home-board-language.md#a-small-board-size--small)) | you want `/action_items` to read like a small hand-off feed: each case one block with its steps numbered under it, the title counting cases, On others by person | a line per item |
| Filtering `/action_items` by holder (`/action_items who:<holder>`, [home-board-language.md](docs/home-board-language.md#filtering-action_items-by-holder-who)) | you want everything `you`, `me`, or one person/team owes in full (past the line and session caps), with autocomplete for current holders | `/action_items` shows every holder group together |
| Link icons (`[home] link_icons` in `hydra.toml`, [home-board-language.md](docs/home-board-language.md#link-icons)) | you want a Slack link or a maintenance task to show another icon than 🔗 or ⚙️ on the board and in feeds | the defaults, 🔗 and ⚙️ |
| Ticket links (`[tickets]` in `hydra.toml`, [home-board-language.md](docs/home-board-language.md#ticket-links)) | a board line names a ticket (`NOCF-123`) and you want a tap to open it | the key is plain text |
| A Home layout (`[home.discord]`, `[home.slack]` in `hydra.toml`, [home-board-language.md](docs/home-board-language.md#layouts)); a specialist's `home_layout` ([specialists.md](docs/specialists.md)) | you want a different order of blocks on `/action_items`, or to add the tree, the idle line or Recent to it, or the Slack Home tab as a tree of every session with children nested (the tab is the classic board until `[home.slack]` is set), or a specialist's overview with its holder groups in another order | `/action_items` draws On you, On me, On others; `/sessions` draws the tree and idle; the Slack tab is the classic board |
| Relaunching a session (`hydra relaunch <name>`, [commands.md](docs/commands.md#relaunch-a-session-to-load-hydras-new-tools)) | a running session still writes `reply` or `set_progress` in an old shape after a restart changed them; a boot whose tools changed does this for each live session by itself, silently, after its next turn | kill the session and send it a message, which revives it by resume |
| Outgoing legibility gate (`[experiments] legibility_gate = true` in `hydra.toml`, [reference.md](docs/reference.md#configuration)) | you want sessions' outgoing human-facing Discord/Slack messages checked before sending against short-form legibility rules (experimental; in-session mod on Claude, daemon-side on agy/Codex/omp; skips `send_to_thread`) | sessions send messages as written |
| Standards (`[standards.<name>]` in `hydra.toml`, [reference.md](docs/reference.md#configuration)) | you want each session to read a file of yours before it uses certain tools, such as your writing style before it drafts a message you will send (Claude sessions) | put its text in the CLAUDE.md your sessions load, where it is read at the start and not at the moment it matters |
| Disowning a session (`hydra disown <name>`, [commands.md](docs/commands.md#take-over-a-session-another-session-started)) | you drive a session another session spawned, and it should stop reporting to its spawner and leave that spawner's tree on /sessions | the spawner keeps its hold: every turn the session ends is relayed to it as an unreported report |
| Restarting the daemon while a review is running ([commands.md](docs/commands.md#a-restart-while-a-review-runs)) | you restart often (`hydra restart`, `restart` in chat) while sessions review each other | `hydra restart` names the runs in progress and stops; add `--force` (`restart +force` in chat) to go on. The run is saved to disk and picked up on boot: its reviewer rejoins, or the thread is told what was lost and how to run it again |
| Reactions to a session (`reactions` on a place, [discord.md](docs/discord.md#discord-specific-behavior), [slack-connector.md](docs/slack-connector.md)) | you want a ✅ on a session's message to tell it that step is done, without typing a reply | type it in the thread: `done` |
| Turning off Slack edit delivery (`[slack] deliver_edits = false` in `hydra.toml`, [slack-connector.md](docs/slack-connector.md)) | you do not want sessions bound to Slack threads to hear your live edits to your own Slack messages | on by default: your own live edits to your own messages in bound Slack threads are delivered once with the updated text (edits made while disconnected are missed) |
| The bot in more than one Discord server ([discord.md](docs/discord.md#when-the-bot-is-in-more-than-one-server)) | a pin, reaction or thread fails in one server and works in another | `hydra health --daemon discord` names each server where the bot's role lacks a permission hydra uses; until you read it, you learn of a gap when the call fails |
| A spawn default of another engine (`HYDRA_MODEL=neon` in `<state dir>/.env`, [reference.md](docs/reference.md#configuration)) | spawns that name no model should run on agy or Codex; add `HYDRA_REVIEW_MODEL` when reviews should stay on another model | spawns and reviews that name no model run Claude; name the model each time (`spawn neon: …`) |
| Schedules ([schedules.md](docs/schedules.md)) | something should run on a clock | — |
| Decision cards (`[decisions] enabled = true` in `hydra.toml`; the `decision` tool; `decisions` in chat, [decisions.md](docs/decisions.md)) | sessions should put a choice to you as buttons, and you want to see what waits on you | nothing: it is off unless you turn it on, and a session asks in prose and you reply in the thread |
| Your rules files (`[operator_rules]` in hydra.toml, [decisions.md](docs/decisions.md#rules-files-and-kinds)) | you turned on decisions, and you want sessions to guess your pick from rules you wrote, to act on one and report it, and to propose edits to those files that only your Approve writes | sessions ask with no rule behind their pick; you edit your rules yourself |
| A session voiding its own config proposal (`hydra config void <id>`, `hydra config propose --replaces <id>`, [reference.md](docs/reference.md#configuration)) | a session proposes hydra.toml or rules edits and then changes its mind, and you want its stale cards gone without rejecting each | you reject the stale card, or it expires after 24 h |
| Decisions waiting at a destroy (`hydra kill --destroy --drop-decisions`, [decisions.md](docs/decisions.md#kills-and-destroys)) | a session's destroy (`kill_session` with `destroy`, or `hydra kill --destroy`) is refused because decisions wait on you, and you want it to go anyway | answer them, or end the session from your own shell or chat: your kill is never held |
| The measures and the why row (`decisions`, [decisions.md](docs/decisions.md#measures-and-the-why-row)) | you want to see whether sessions' guesses hold and how often you override, and tell a session why one missed | `decisions` lists what is open; say why in the thread |
| What a thread shows of the sends between sessions (`[threads] session_notes`, [reference.md](docs/reference.md#configuration)) | you want to change the notes between sessions that your threads show | a line per question or result; sessions get each other's full messages either way (`"rolling"` keeps one message, `"off"` shows none) |
| A connector app, router, `[[rules]]` and `[guard]` ([slack.md](docs/slack.md#which-setup-do-you-want)) | people other than you tag a bot and need a session picked for them | the gateway alone |
| Latest status (`[threads] latest_status`, [reference.md](docs/reference.md#configuration)) | you want to see a session's closing words when a turn ends without posting (`[threads] latest_status = true`) | off by default. On: one quiet status a thread, for every engine: a folded `Status` line on the web app, a silent "Latest from" message on Discord, one message edited in place on Slack |

## Web app on a phone

The web app listens on this Mac only. To open it from a phone over Tailscale, give hydra.toml your login and the addresses of the devices that may come in:

```toml
[gateways.web]
tailscale_login = "you@example.com"
tailscale_devices = ["100.64.0.7", "fd7a:115c:a1e0::7"]   # a device has two addresses: list both
```

Restart hydra, then run `tailscale serve --bg 7434`. `hydra web phone` says what is still missing and lists your devices. Never point Serve at 7433, use `--tcp`, or turn on Funnel.

With no signal the app opens on the last board and chats it read, marked "Offline, as of" that time. What you write is held on the phone and sent once when hydra is reachable. It is not sent, and says why, if its question has closed or its session has ended.

### Several hydras in one app

The page of one hydra can show others too, with a switch at the top of the sessions. The phone talks to each one directly. On the hydra whose page you open:

```toml
[gateways.web]
hydras = { Work = "https://laptop.tail1234.ts.net" }
```

On each other one, beside its own `tailscale_login` and `tailscale_devices`:

```toml
[gateways.web]
pages = ["https://mac.tail1234.ts.net"]
```

Restart both. A device that isn't in the other's `tailscale_devices` never sees it in the switch. Listing a computer there lets every program on it in, its agents included. The switch shows only at the Tailscale address, not on localhost.

For alerts from all of them, each must sign with the same key. Stop the other web hydra, run `hydra web key | ssh laptop hydra web key --set` on the first, then start it again.

### Alerts on the phone

On an iPhone (iOS 18.4 or later) or in Chrome on Android, add the web app to the Home Screen (on Android choose **Install**, not a shortcut) and tap **Turn on** at the top of Home. When a session starts needing you, the phone shows its name and question; a tap opens the question screen. Apple, or Google on Android, carries the message and cannot read it. Only a device still in `tailscale_devices` is sent to. A chat's newer alert is sent to take the place of its older banner, and opening the app clears the banners of chats that no longer wait, where the phone's browser supports either.

**Later** on a question takes it off the count and the alerts for 2 hours or until 8:00. **Done** on a to-do or hydra's own "Needs you" (in its chat, on its Home row, or `d` on the Needs you screen) clears it without sending the session anything. A question ends when you answer it, a card when you choose, and a merge on GitHub, so those have no Done. An ask keeps its Later, and alerts you once, however its session rewords it; if the words changed before you pressed Done, nothing is cleared and the new words are shown. An item comes back when its session changes what it asks, its act or its link, or sends a newer `since`. After a handoff the new session starts afresh, so an item it sends again comes back; a recovered session keeps it cleared. In a chat each reminder has its own Later and Done. **Mute alerts**, in a session's ⋯ menu, stops its alerts only. On a keyboard, `a` to `d` tap the open card's answers.

### Hands-free

An iPhone Shortcut run by Siri can read what needs you and send what you say back. It uses the phone access above: `GET /api/brief` answers `{ say, question }`, and `POST /api/brief/answer` with that `question` and your words as `text` answers `{ say }`. It sends only while that question still waits; stuck sessions, long questions and merges a session declares are answered on screen. It can also tell a running session something by name (`POST /api/brief/tell` with `name`, `text` and a `key`, answering `{ say, after }`) and read its newest reply (`GET /api/brief/reply?name=…&after=…`). Nothing is told over an open question, and the session is told the words were said by voice. `GET /api/brief?heard=…`, with the `heard` of the last answer, goes on to the next question. Anyone who can run the Shortcut can answer, tell and listen, so turn Siri off on the locked phone if that matters.

### Voice dictation

Add `[voice]` to `hydra.toml` to show a mic button in the web app's Chat, Home Start, and Needs-You Reply boxes (hidden until configured and supported by the browser). Tapping stops recording and inserts the transcribed text into your draft box to review before sending.

Pick one provider:

```toml
# Local MLX server (Parakeet/Canary, $0 — default url http://127.0.0.1:8123/transcribe)
[voice]
provider = "local"
# url = "http://127.0.0.1:8123/transcribe"

# OpenAI Whisper / GPT-4o Transcribe
# [voice]
# provider = "openai"
# api_key_env = "VOICE_OPENAI_API_KEY"
# model = "gpt-4o-mini-transcribe"

# Deepgram
# [voice]
# provider = "deepgram"
# api_key_env = "VOICE_DEEPGRAM_API_KEY"
# model = "nova-3"

# ElevenLabs
# [voice]
# provider = "elevenlabs"
# api_key_env = "VOICE_ELEVENLABS_API_KEY"
```

Put cloud API keys in the state directory's `.env` under the variable named by `api_key_env` (daemon-only; scrubbed from spawned sessions). Optional `hints = ["hydra", "otter"]` biases recognition toward project terms (supported by `openai` and `deepgram` `nova-3`).

### Web app settings

The gear under the sessions sets the name and icon the web app shows (the icon is also the browser tab's, and both apply at once, with no restart; they live in the state folder, not hydra.toml, and a Home Screen app already installed may keep its old name and icon until it is added again), adds and removes the other computers (`[gateways.web] hydras`), turns this phone's alerts on or off and sends a test, sets `HYDRA_MODEL` in the state `.env`, and restarts hydra. It never changes who may come in.

## Remote hosts

Run Claude sessions on another machine while keeping all threads, web chat history, attachments, and handoffs in this hydra. The remote worker dials out to your daemon over WebSocket, so the remote machine needs no Discord or Slack tokens. Transcripts mirror back to this daemon so chat history stays readable even after the remote host disconnects.

On the daemon machine, add `[host_server]` and one `[hosts.<name>]` table per remote machine to `hydra.toml`:

```toml
[host_server]
port = 7440
# hostname = "127.0.0.1"      # default; expose via Tailscale or a reverse proxy for WSS

[hosts.mini]
# token_env = "HYDRA_HOST_TOKEN_MINI"   # default env var name (daemon .env + worker shell)
# max_sessions = 4
# spawn_cwd = "/Users/you/projects"
# ssh = "you@mini.tail1234.ts.net"      # optional, enables `hydra attach <name>`
# expected_hostname = "mini.local"      # optional; pinned on first connect otherwise
# expected_state_dir = "/Users/you/.hydra/host/mini"
```

Put a shared bearer token in the daemon state `.env` under `token_env` (default `HYDRA_HOST_TOKEN_<HOST>`), restart the daemon, then connect from the remote machine:

```bash
HYDRA_HOST_TOKEN_MINI="..." hydra host connect wss://daemon.example.ts.net/ws --host mini
```

The worker also reads `~/.hydra/host/<name>/.env` on the remote machine: keep the bearer token there, and an `ANTHROPIC_API_KEY` or `HYDRA_FALLBACK_OAUTH_TOKEN` for its Claude sessions ([how they sign in](docs/claude-token.md#remote-machines)).

Pass `--spawn-cwd <dir>` or `--token-env <VAR>` to override defaults. A plaintext `ws://` URL works only for this machine (`localhost`, `127.0.0.1`, `[::1]`): anywhere else it would send the token unencrypted, so it is refused unless you pass `--allow-insecure-ws` (for a link that is already encrypted, such as a tailnet address). On the first connect, hydra pins the remote machine's hostname and state dir in `<state dir>/host-identities.json` and refuses mismatches afterward. If `ssh` is set, `hydra attach <name>` opens a terminal straight onto the remote session's tmux pane.

## Docs

**Set up**
- [Web app](docs/web.md): talk to sessions from a browser and phone, with no Discord or Slack.
- [Discord](docs/discord.md) or [Slack](docs/slack.md): create the bot, tokens, first operator. [First-machine tips](docs/ONBOARDING_TIPS.md).
- [Access control](ACCESS.md): who the bot hears, in which channels and threads; upgrading from `access.json`.
- [Claude login fallback](docs/claude-token.md): keep sessions working when the claude.ai login lapses.
- [macOS permissions](docs/macos-permissions.md): recognise and fix a session that can't read your files.

**Use**
- [Walkthrough](docs/walkthrough.md): one project run by a PM session, its implementers and the team's channel.
- [Chat commands by goal](docs/commands.md): what to type to start, steer, review, recover and end sessions.
- [Handoff](docs/handoff.md): move a session to a fresh context in the same thread, keeping its work.
- [Forking](docs/forking.md): start a session from a copy of another's conversation.
- [Other engines](docs/agy.md): sessions on Google's Antigravity CLI; [Codex recovery notes](docs/CODEX_COMMAND_PARITY.md).
- [The session-state language](docs/session-state-language.md): the 25 patterns for how a session reports its state, how hydra decides what is true now, and how any surface shows it. Home is one configuration of it.
- [Decisions](docs/decisions.md): sessions put a choice to you as a card with buttons; your rules files, kills, and the measures.
- [Home board](docs/home-board-language.md): how sessions report progress (including `wait_until`, `meanwhile`, `woken_at`, and `not_started` items) on Discord's `/action_items`, and the layouts a surface may draw it in. Slack's Home tab is the older classic board unless `[home.slack]` opts in (see the page's last section).

**Extend**
- [Specialists](docs/specialists.md): standing named sessions, including ones others may talk to with limited powers; [laying out a specialist's workdir](docs/specialist-workdir.md).
- [Schedules](docs/schedules.md): run something on a clock.
- [Slack connector](docs/slack-connector.md): route what Slack apps hear to specialists by rules; [the router](docs/slack-router.md) and its [example kickoff](docs/router-kickoff.example.md).

**Look up**
- [Concepts](docs/concepts.md): the words hydra uses and how the pieces connect.
- [Reference](docs/reference.md): CLI, configuration, tools, sessions, troubleshooting. [Exit codes and result words](docs/exit-codes.md).
- Every `hydra.toml` key: [`hydra.example.toml`](hydra.example.toml). Every CLI command: `hydra --help`. Every chat command: `help`.
