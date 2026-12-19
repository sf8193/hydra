# Discord Setup

## Fast path: `hydra init discord`

Create a Discord application and bot token (steps 1–2 below), then run one command:

```bash
bun install
bun cli/hydra.ts init discord
```

`hydra init discord` verifies your bot token live, prints a ready-made invite link, pairs you as operator via a 6-digit DM code (or a pasted user ID), and writes `.env` and `hydra.toml`. It offers to sign Claude in, marks Claude's first-run screens done, installs the bridge plugin and runs `hydra preflight discord`. If setup stopped after saving your settings, fix any preflight `✗` and retry with `bun cli/hydra.ts install discord`.

The watchdog starts Hydra automatically via launchd on macOS or a [systemd user timer on Linux](../README.md#linux-startup). If setup reports manual startup, run:

```bash
hydra up discord
```

Use steps 1–6 below if you are setting up manually or scripting a headless machine.

## 1. Create a Discord application and bot

Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**. Give it a name.

Navigate to **Bot** in the sidebar. Give your bot a username.

Scroll to **Privileged Gateway Intents** and enable **Message Content Intent** — without this the bot receives messages with empty content.

## 2. Generate a bot token

On the **Bot** page, scroll to **Token** → **Reset Token**. Copy it — shown once only.

## 3. Invite the bot to a server

Discord requires a shared server for DMs. Navigate to **OAuth2** → **URL Generator**:
- Scope: `bot`
- Bot Permissions: View Channels, Send Messages, Send Messages in Threads, Read Message History, Attach Files, Add Reactions
- Integration type: **Guild Install**

Copy the generated URL, open it, add the bot to your server.

## 4. Install the bridge plugin

The Claude sessions reach the daemon through a plugin. Install it into the config dir the daemon will use (default `~/.claude`):

```bash
bun install
claude plugin marketplace add anthropics/claude-plugins-official   # a fresh config knows only the built-in directory
claude plugin install discord@claude-plugins-official
```

## 5. Configure

Write the token and working directory to `~/.claude/channels/discord/.env`:

```bash
mkdir -p ~/.claude/channels/discord
cat > ~/.claude/channels/discord/.env << 'EOF'
CHAT_PLATFORM=discord
DISCORD_BOT_TOKEN=MTIz...
SPAWN_CWD=~/your/project      # must be an existing directory
EOF
```

Then run `claude` once in a terminal. Accept the onboarding screens and log in, or a detached bot hangs on them. `hydra preflight` warns if this is missing. So that a lapsed login never stops a session, you can also set a fallback token: [claude-token.md](claude-token.md).

## 6. Install, name yourself the operator, start

Find your Discord user id (Settings → Advanced → Developer Mode, then right-click yourself → Copy User ID). In this order:

```bash
bun cli/hydra.ts migrate discord --operator <your-user-id>  # writes hydra.toml with you as operator
bun cli/hydra.ts install discord --cwd ~/your/project       # CLI, preflight and watchdog
hydra up discord                                           # only if setup reports manual startup
```

Fix every ✗ that preflight reports before `hydra up`. Without the `migrate` step the bot is up but drops every DM (`hydra config check` says so); there is no pairing. See [ONBOARDING_TIPS.md](ONBOARDING_TIPS.md) for the gotcha behind each step.

To let the bot into a channel, tag it there as the operator: it adds the channel to `hydra.toml` and runs your message. Add another person with `hydra people add <name> discord:<id>`.

## Discord-specific behavior

- **Threads:** Bot creates threads on messages when `thread_reply = true` is set on the channel's place in hydra.toml. Replies go to the thread, keeping the main channel clean.
- **Typing indicator:** Automatic while Claude is processing.
- **Gateway singleton:** Discord enforces one WebSocket per bot token. The daemon architecture prevents race conditions from multiple sessions.
- **DM spawning:** Discord DMs don't support threads, so `spawn:` from a DM creates the session thread in `DEFAULT_SESSION_CHANNEL` instead.

## User IDs

Discord uses **snowflakes** (numeric IDs like `184695080709324800`). Enable Developer Mode in Discord settings, then right-click → Copy ID on any user or channel.
