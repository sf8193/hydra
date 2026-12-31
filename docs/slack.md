# Slack Setup

Hydra bridges a Slack app to a Claude Code session: you DM the bot (or @mention it in a channel) and Claude replies, with the ability to spawn isolated sub-sessions in threads.

**Two Slack systems.** Hydra talks to Slack in two ways. They are alike in using Slack apps over Socket Mode and in ending at Claude sessions. They differ in what they are for:

| | **The Slack gateway** | **The Slack connector** |
|---|---|---|
| What it is | Slack as the operator's own chat surface (`gateways/slack.ts`, `CHAT_PLATFORM=slack`), as Discord is for a Discord daemon | Slack as a source of events, routed by hydra.toml (`connectors/slack/`, in every daemon, Discord's included) |
| What it does | the operator talks to the byte, spawns sessions in threads, runs commands | delivers what its apps hear to specialists, to threads bound to sessions, and to restricted specialists; it runs no commands, and routing never reads what a message says |
| Configured by | `.env` (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`) and `hydra.toml` (`operator`, `[places.…access]`, `[gateways.slack]`) | `[slack.apps.<id>]`, `[[rules]]`, `reachable_by` in hydra.toml |
| Connections | one, on the gateway's app | one per app declared, each with an optional operator token (reads; rewrites the operator's own messages from main) |

## Which setup do you want?

Start with the gateway alone. Add a connector app only when you need what it does. Most single-operator setups never do.

| | **Gateway only** (default) | **Gateway + connector app with a router** (advanced) |
|---|---|---|
| hydra.toml | `operator`, `[people]`, `[gateways.slack]`, one `[places."slack:<channel>".access]` per channel. No `[slack.apps.*]`, no `[[rules]]`, no router specialist | all of that, plus `[slack.apps.<id>]` with `router = …`, a router specialist and `[[rules]]` |
| Slack apps | one | two: the gateway's and a separate connector app (never the same token pair) |
| Who can reach it | the operator, and anyone a place's `allow` lists | roles in `reachable_by`, so people outside the operator can tag the app and get a session |
| What picks the session | you: you tag the bot or spawn in a thread, and that thread is the session | the router reads an untaken tag and binds the thread to a live, revived or new session |
| Hears threads the bot is not in | no: the bot must be a member of the channel | yes, with `operator_token_env` (your user token) |
| Cost | none | a second app and its tokens, a router session that runs on the operator's account, and routing rules to tune (`hydra events`, `hydra conversations bind`) |
| Failure mode | a message nobody tags is ignored | reusing the gateway's tokens for the app splits events between two connections; hydra refuses to load that file |

**Router, in short.** Pros: people other than the operator can tag the app and get a session (limited by `reachable_by`); with your user token it hears threads the bot never joined; it reuses or revives the session that already fits instead of making a new one; every decision is auditable (`hydra events`). Cons: a second Slack app and tokens; a router session that runs on the operator's account, unconfined; tiers you tune by hand; and a single operator gets nothing from it. **Gateway only:** one app and nothing to debug, but only the operator and a place's `allow` list can reach it, and a thread the bot is not in is invisible.

**Moving from connector back to gateway only:** delete every `[slack.apps.*]` block, the router specialist, the `[[rules]]` that name it and any specialist only the router reached, keep `[gateways.slack] listen = true` and the `[places]` blocks, then run `hydra config check slack` and restart. No `.env` change is needed.

The sections below set up the gateway. [Apps in hydra.toml](slack-connector.md#apps-in-hydratoml) onward is the connector.

**Flow (gateway):** `Slack ⇄ SlackGateway ⇄ daemon ⇄ bridge (MCP plugin) ⇄ Claude Code`. The bridge is an MCP server loaded into Claude that relays messages and tool calls over a unix socket.

## Prerequisites

- `bun`, `tmux`, and the `claude` CLI on your PATH
- A Slack workspace where you can create an app (or an admin who can approve one)

## Fast path: `hydra init slack`

For the **Slack gateway**, one command walks through the whole setup:

```bash
bun install
bun cli/hydra.ts init slack
```

`hydra init slack` suggests a bot name. Enter an app configuration token from **Your App Configuration Tokens** at [Your Apps](https://api.slack.com/apps) to let Hydra create the app and open Slack's approval page. Click **Allow**. If your workspace requires admin approval, wait for approval before copying the bot token. If the browser doesn't open, follow the URL printed in the terminal.

Init verifies both tokens and finds you as operator from the configuration token, or asks for your member ID (your name in Slack → ⋯ → Copy member ID). It writes `.env` and `hydra.toml`, installs the bridge plugin and runs preflight. The watchdog starts Hydra automatically where available. If setup reports manual startup, run:

```bash
hydra up slack
```

**Linux over SSH:** Without linger, the systemd watchdog and its sessions can stop at the last logout. To keep them running and start at boot, run `loginctl enable-linger "$(id -un)"` (may require administrator approval).

Without a configuration token, init prints a pre-filled manifest link and the manifest itself: follow its steps by hand (create the app from the manifest, generate an app-level token with `connections:write`, install, copy the `xapp-` and `xoxb-` tokens). Slack apps are named uniquely per workspace.

**A picture for the bot:** in the app's settings, **Basic Information → Display Information → App icon**, you can upload hydra's: [avatar-512.png](../brand/social/minimal/avatar-512.png).

**Interrupted setup:** If you've already saved `.env` and `hydra.toml`, run `bun cli/hydra.ts install slack` to retry installation. If you exited while waiting for admin approval, open the existing app at [Your Apps](https://api.slack.com/apps), finish **Install to Workspace** if needed, and run `init slack` again. Leave the configuration token blank, skip the creation link and supply the existing app's `xapp-` and `xoxb-` tokens. You can generate a new `connections:write` token under **Basic Information → App-Level Tokens**.

> **Use your own app: don't share one.** A Slack app is a single event stream: pointing a second daemon at the same app token splits messages unpredictably across both. One daemon per app token.

**An app made before reactions or Agents:** App Manifest → add `"reaction_added"` to `settings.event_subscriptions.bot_events` → Save → Reinstall (`reactions:read` is already in the scopes). For session thread titles (emoji, name, description through Slack's Agents feature): Agents → turn on **Agent experience** (adds `assistant:write`) → Reinstall, then restart the daemon. This also moves the bot's DMs to Slack's agent layout; without it, threads stay untitled and the daemon logs why.

## What init writes

Both files live in the daemon's **state dir**, default `~/.claude/channels/slack/` (override with `HYDRA_STATE_DIR`). `.env` holds `CHAT_PLATFORM=slack`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` and `SPAWN_CWD` (an existing directory); see [`.env.example`](../.env.example). `hydra.toml` holds `operator = "operator"` and `[people.operator]` with `addresses = ["slack:U…"]`: who may DM the bot. `hydra migrate slack --operator U…` writes the same file if you skip init.

To admit a channel, tag the bot there as the operator: hydra adds `[places."slack:<channel id>".access]` to `hydra.toml`. The bot never joins a channel itself: invite it too. Gate settings for the workspace go under `[gateways.slack]` (`listen`, `off`, `mention_patterns`; `ack_reaction` loads but does nothing on Slack).

A tag in a channel the bot is in arrives as two events, `message` (with the message's files) and `app_mention`. The gateway delivers one: the `message` copy; an `app_mention` waits one second for it and is delivered alone only when none comes (a channel the bot is not in). **Another app's posts.** The gateway hears another app (a bot) like a person, but only one that `hydra.toml` declares: a `[people]` entry whose address is the app's Slack user id (`slack:U…`). An undeclared app is dropped (`droppedApp`, `sessions/access.ts`), and the daemon logs it on stderr when it tags this bot. A declared app is then judged by the place's `allow` like any person. One exception: a post Slack labels `subtype: bot_message` (an incoming webhook, or a legacy app) is dropped at the gateway before `[people]` is read, declared or not (`gateways/slack.ts`). The connector lets that subtype through, and then hears the post only when it carries a user id that `[people]` declares.

**The gateway's app is not a connector app.** The gateway opens its own Socket Mode connection with `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`. The connector opens one more for each app hydra.toml declares, in every daemon. If hydra.toml declares an app whose `bot_token_env`/`socket_token_env` name those same two variables, the same Slack app gets two connections, and Slack hands each event to only one of them, unpredictably. On a Slack daemon (`CHAT_PLATFORM=slack`) hydra.toml refuses such an app when it loads, naming the key; `hydra config check slack` says the same. So to route Slack by specialists and rules beside the gateway, create a **separate** Slack app for the connector and declare that one ([Apps in hydra.toml](slack-connector.md#apps-in-hydratoml)), with its own variables:

```toml
[slack.apps.default]
bot_token_env = "CONNECTOR_SLACK_BOT_TOKEN"
socket_token_env = "CONNECTOR_SLACK_APP_TOKEN"
```

hydra.toml never holds a token, only the names of the variables that do. Keep one connection per token pair: do not point two apps, the gateway and an app, or a second daemon at the same one.

`ack_reaction` has no effect on Slack: the Slack gateway posts no reactions, because a bot's reaction sends a push notification (`gateways/slack.ts`).

## Run

The bridge plugin is `discord@claude-plugins-official` on both platforms. The watchdog uses launchd on macOS or a [systemd user timer on Linux](../README.md#linux-startup). Init signs Claude in for Hydra's config dir (if you skipped that, run the command it printed). If Codex, agy or `gh` is installed, init reuses its existing login and only prompts when it has none (`gh` needs one for Hydra to watch pull requests). Init also marks Claude's first-run screens done, so a detached bot does not hang on them. After startup, check the daemon:

```bash
hydra --daemon slack health
```

> ⚠️ **The `channelsEnabled` gate.** On claude.ai Team/Enterprise plans the organization must enable channels in **managed settings**. Init offers to set it on macOS (`sudo`). On Linux, ask your administrator to check [channel policy](https://code.claude.com/docs/en/channels#enterprise-controls) and `/etc/claude-code/managed-settings.json`.

> ⚠️ **Disable any native Slack connector** (claude.ai → Connectors). If Claude has a built-in Slack/Runlayer connector, it may post through that, under *your* username, instead of the bridge.

A fallback token keeps sessions running when your Claude login lapses: [claude-token.md](claude-token.md). [ONBOARDING_TIPS.md](ONBOARDING_TIPS.md) has the gotcha behind each step.

Healthy = daemon log shows `slack gateway: connected as <bot>` **and** `bridge registered for session main`. With an app declared in hydra.toml, also expect `daemon: slack connector: catch-up (boot, deep): done` once for each app; an app that did not connect logs `slack connector for <name> (<id>) off (…)` and says which key to fix. Then DM the bot.

## More

How apps are declared, how a message is routed to one, what each app hears, replies, keyed and held posts (`hydra deliver --at`: one post Slack holds for its time), health and alerts, and known limits: [slack-connector.md](slack-connector.md).

## Adding an app

*Slack connector.*

1. **Declare it:** [`[slack.apps.<id>]`](slack-connector.md#apps-in-hydratoml) in hydra.toml with `bot_token_env` and `socket_token_env` (and `operator_token_env` if it should read threads as the operator).
2. **Create it:** `hydra slack manifest <id>` prints its manifest. Create the app from it at api.slack.com/apps, install it, and put its tokens in the variables the keys name, in `.env`.
3. **Restart the daemon only if the token variables are new:** it reads them from its environment when it starts. If they are already set there, the app connects when hydra.toml loads, with no restart.
4. **Invite the bot** to the channels it should hear. For a channel more than one app is in, `default_app` says which answers an untagged message; `pinned_to` on a specialist pins it to an app.
5. **Add the membership events to every existing app.** A second app changes the first: add `member_joined_channel` and `member_left_channel` under Event Subscriptions of each app that already exists (`hydra slack manifest <app>` lists them) and reinstall each, so a join or a leave is noticed at once. Until you do, hydra alerts once, naming the app, when an invite goes unreported, and a join is noticed only when a tag asks or within ten minutes.
6. **Check:** `hydra route --person <person:id> --place <place> --app <app:id>`, then `hydra health` (the new app's line, with its scope status; see the [runbook](slack-connector.md#health-and-alerts-per-app) if it is not `up`).

## Specialists

What a restricted or write-confined specialist can and cannot do, and how to declare one: [specialists.md](specialists.md).

## Troubleshooting

*Slack gateway.* Symptoms on both platforms are in [reference.md](reference.md#troubleshooting).

| Symptom | Cause / fix |
|---|---|
| Bot never responds, no error | `channelsEnabled` gate ([Run](#run)) — check managed settings first. |
| Bot replies as *your username* ("Sent using Runlayer…") | A native Slack connector is intercepting — disable it ([Run](#run)). |
| Spawned session greets but ignores your thread replies | The daemon's `CLAUDE_CONFIG_DIR` lacks the bridge plugin, so the spawn never registered. Set `CLAUDE_CONFIG_DIR` in the `.env` to a dir that has it, then `hydra restart slack`. |
| "socket not found" | Daemon isn't up — run `hydra up slack`. |
| Bot stopped hearing anything after the Mac slept | Slack can switch the app's events off while the daemon is unreachable: api.slack.com/apps → the app → **Event Subscriptions** → turn **Enable Events** back on. |
| Daemon exits immediately | `SPAWN_CWD` is required. |
| An entry in `hydra.toml` loads clean but nothing happens | `hydra config check` proves only that the file loads. Check that the sender is declared in `[people]` and named in the place's `allow`, and that the bot is a member of the channel. An undeclared app that tags the bot is logged as "dropped a message that tags this bot". `hydra route` needs a connector app declared; on a gateway-only setup it says `no app "default"`. |

## Message formatting

*Slack gateway and Slack connector.* Plain replies (the gateway's, and a specialist's reply or edit through the connector) are sent via Slack's `markdown_text` field, so the bot can use the **full GitHub-flavored Markdown palette** and it renders natively:

- **bold** (`**x**`), _italic_ (`_x_`), ~strike~ (`~~x~~`), `inline code`
- fenced ```code blocks```, `> blockquotes`, `---` dividers
- bullet lists (`- ` / `* `, nested), numbered lists (`1.`), and **tables** (`| a | b |`)
- headings (`#`), links (`[label](url)`), and emoji (`:tada:` / unicode)

Constraints: `markdown_text` caps at ~12k chars (longer messages fall back to classic mrkdwn), and **button/permission prompts** use Block Kit (classic mrkdwn, fewer features). One rule (`messageBody`, `shared/slack-client.ts`) serves both: a reply or edit goes as `markdown_text` unless it is over the cap or already Slack mrkdwn, so a tag (`<@U…>`, `<!here>`, `<#C…>`) needs no special case: Slack stores one in a `markdown_text` post as the same `rich_text` `user` element as in a classic `text` post (checked by reading both back, 23 Nov). Write Markdown: bold is `**x**`, and `*x*` is italic. This layer only guarantees the palette renders — it imposes **no house style**. How a given bot *presents* (terse vs detailed, emoji, when to use a table vs bullets) belongs in that bot's own instructions / `CLAUDE.md`.

## Spawned sessions

*Slack gateway.* DM `spawn: <anything, multi-paragraph ok>` to fork an isolated Claude session in a thread. The confirmation includes `tmux attach -t <name>` so you can view/drive it from any terminal. Replies in that thread route back to the spawned session; the rest of your DMs go to the main session.
