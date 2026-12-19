# Hydra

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
- [tmux](https://github.com/tmux/tmux) — install with your distribution's package manager or `brew install tmux` on macOS
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) with channels support (2.1.80 or later). Keep it current for compatibility with the plugin marketplace.

## Quick Start

```bash
# 1. Install dependencies
bun install

# 2. Run the guided setup (Slack: creates the app from a configuration token and installs it; or prints the manifest link.
#    Discord: prints the invite link.
#    verifies tokens live, finds you as operator (Slack: your member ID; Discord: DM code or ID), writes .env + hydra.toml,
#    installs the bridge plugin and CLI, checks the setup and configures the watchdog where available)
bun cli/hydra.ts init discord   # or: bun cli/hydra.ts init slack

# 3. If preflight flags Claude login or onboarding, run `claude` once in a terminal
#    (optional: a fallback token for when that login lapses, docs/claude-token.md)

# 4. If setup reports manual startup or you previously stopped Hydra:
hydra up discord                # or: hydra up slack
```

Manual setup without the wizard: see [Discord](docs/discord.md) or [Slack](docs/slack.md). Set the operator before installing the watchdog.

### Linux startup

Use the same `init` command on Linux. With a working systemd user manager, Hydra enables a user timer after preflight passes. The timer starts the daemon automatically, checks it every two minutes, and starts again at login. Check it with `systemctl --user status hydra-watchdog-slack.timer` (substitute `discord` as needed). `hydra down slack` disables the timer and stops the daemon until `hydra up slack` or another install. `hydra uninstall slack` removes the watchdog files.

Without a user manager, start Hydra manually with `hydra up slack`. The CLI lives in `~/.local/bin`; add that directory to your shell's `PATH` if needed. On macOS the watchdog uses launchd.

If setup already wrote `.env` and `hydra.toml`, run `bun cli/hydra.ts install slack` from the checkout to finish with your saved credentials. This also works after an older installer stopped at `launchctl`. If a stale `claude` shadows a system version that supports channels, Hydra can use `/usr/bin/claude` for its own launches. Check the selected tools with `hydra preflight slack`.

## Platform Setup

- **[Discord Setup](docs/discord.md)** — bot creation, token, permissions, first operator
- **[Slack Setup](docs/slack.md)** — the Slack gateway (the operator's chat surface): app manifest, Socket Mode, tokens; and the Slack connector (events routed by hydra.toml)

## Do I need this?

Most setups need only the first row. Add a row when you hit its "Add it when".

| Feature | Add it when | Until then |
|---|---|---|
| Gateway, operator and places (what `hydra init` writes) | always | — |
| [Linux watchdog](#linux-startup) (automatic with user systemd) | you want Hydra to recover after a crash | start it with `hydra up <platform>` |
| A teammate in a place's `allow` ([ACCESS.md](ACCESS.md)) | they should drive sessions in that channel | 👍 the bot's "Stranger danger" prompt: that one person, in that one thread (they may still need to tag the bot) |
| A session bound to a thread ([ACCESS.md](ACCESS.md#binding-a-session-to-a-thread)) | a session started elsewhere should follow a channel thread | — |
| Specialists ([specialists.md](docs/specialists.md)) | a standing job with a fixed name (an on-call watcher, a digest), or a bot other people may use with limited powers (they reach it through a connector app and a `[[rules]]` entry) | `spawn:` a session |
| A session's script setting its own progress (`hydra progress`, [reference.md](docs/reference.md#cli)) | a script a session runs (a ledger, a merge helper) changes what the operator should see on /action_items, and waiting for the model to say so leaves the board stale | the session's `reply` or `set_progress` |
| A Home layout (`[home.discord]`, `[home.slack]` in `hydra.toml`, [home-board-language.md](docs/home-board-language.md#layouts)); a specialist's `home_layout` ([specialists.md](docs/specialists.md)) | you want a different order of blocks on `/action_items`, or to drop the tree, the idle line or Recent, or the Slack Home tab as a tree of every session with children nested (the tab is the classic board until `[home.slack]` is set), or a specialist's overview with its holder groups in another order | `/action_items` draws On you, On me, On others, the sessions, idle and recent; the Slack tab is the classic board |
| Disowning a session (`hydra disown <name>`, [commands.md](docs/commands.md#take-over-a-session-another-session-started)) | you drive a session another session spawned, and it should stop reporting to its spawner and leave that spawner's tree on /action_items | the spawner keeps its hold: every turn the session ends is relayed to it as an unreported report |
| Restarting the daemon while a review is running ([commands.md](docs/commands.md#a-restart-while-a-review-runs)) | you restart often (`hydra restart`, `restart` in chat) while sessions review each other | `hydra restart` names the runs in progress and stops; add `--force` (`restart +force` in chat) to go on. The run is saved to disk and picked up on boot: its reviewer rejoins, or the thread is told what was lost and how to run it again |
| Schedules ([schedules.md](docs/schedules.md)) | something should run on a clock | — |
| A connector app, router, `[[rules]]` and `[guard]` ([slack.md](docs/slack.md#which-setup-do-you-want)) | people other than you tag a bot and need a session picked for them | the gateway alone |

## Docs

**Set up**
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
- [Home board](docs/home-board-language.md): how sessions report progress on Discord's `/action_items`, and the layouts a surface may draw it in. Slack's Home tab is the older classic board unless `[home.slack]` opts in (see the page's last section).

**Extend**
- [Specialists](docs/specialists.md): standing named sessions, including ones others may talk to with limited powers; [laying out a specialist's workdir](docs/specialist-workdir.md).
- [Schedules](docs/schedules.md): run something on a clock.
- [Slack connector](docs/slack-connector.md): route what Slack apps hear to specialists by rules; [the router](docs/slack-router.md) and its [example kickoff](docs/router-kickoff.example.md).

**Look up**
- [Concepts](docs/concepts.md): the words hydra uses and how the pieces connect.
- [Reference](docs/reference.md): CLI, configuration, tools, sessions, troubleshooting. [Exit codes and result words](docs/exit-codes.md).
- Every `hydra.toml` key: [`hydra.example.toml`](hydra.example.toml). Every CLI command: `hydra --help`. Every chat command: `help`.
