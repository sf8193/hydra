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

**Linux over SSH:** Without linger, the systemd watchdog and its sessions can stop at the last logout. To keep them running and start at boot, run `loginctl enable-linger "$(id -un)"` (may require administrator approval).

Use steps 1–6 below if you are setting up manually or scripting a headless machine.

## 1. Create a Discord application and bot

Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**. Give it a name.

Navigate to **Bot** in the sidebar. Give your bot a username. For its picture, you can upload hydra's: [avatar-512.png](../brand/social/minimal/avatar-512.png).

Scroll to **Privileged Gateway Intents** and enable **Message Content Intent** — without this the bot receives messages with empty content.

## 2. Generate a bot token

On the **Bot** page, scroll to **Token** → **Reset Token**. Copy it — shown once only.

## 3. Invite the bot to a server

Discord requires a shared server for DMs. Navigate to **OAuth2** → **URL Generator**:
- Scope: `bot`
- Bot Permissions: View Channels, Send Messages, Send Messages in Threads, Read Message History, Create Public Threads, Attach Files, Add Reactions, Pin Messages, Manage Threads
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
- **Reactions to a session:** with `reactions` on the channel's place, a person's emoji in a session thread reaches that session, so a ✅ on its message tells it that step is done without a typed reply:

  ```toml
  [places."discord:<channel id>"]
  reactions = "bot-messages"   # or "all": on anyone's message in the thread. Default "off".
  ```

  The session reads `reacted ✅ to "<first line of the message>"`, with the message's id. Each reaction counts once (per message, emoji and person), from the people the channel hears (the operator, its `allow`, or a stranger you let into that thread), up to 30 a person in 10 minutes. It reaches the session even in a thread that otherwise hears only tags (a reaction cannot tag). It never starts or revives a session, and the session owes no reply to it. Your 👍 or 👎 that answers a waiting "Stranger danger" prompt, and any 🔪 (yours deletes the message), keep their own meaning and are not passed on; any other thumb is a reaction like the rest. A reaction made while hydra was disconnected is not recovered. Name the channel by id: `discord:#name` is refused.
- **Typing indicator:** Automatic while Claude is processing.
- **Gateway singleton:** Discord enforces one WebSocket per bot token. The daemon architecture prevents race conditions from multiple sessions.
- **DM spawning:** Discord DMs don't support threads, so `spawn:` from a DM creates the session thread in `DEFAULT_SESSION_CHANNEL` instead.

## When the bot is in more than one server

Each server grants the bot its own permissions through the bot's role. `hydra health --daemon discord` prints one line for every server where the role lacks something hydra uses, and nothing for a server with no gap:

```
Old server: missing Add Reactions, Pin Messages (the bot's role; a channel may grant it)
```

The daemon logs the same lines once at boot. Hydra uses View Channels, Read Message History, Send Messages, Send Messages in Threads, Create Public Threads, Add Reactions, Attach Files, Pin Messages and Manage Threads. The invite link `hydra init` prints asks for all nine; a server invited another way, or one whose role was trimmed, names what it lacks, and you add it to the bot's role in that server's settings. Health reads the bot's role, not each channel's own settings, so a line is a gap in the role: a channel may still grant it, and a channel that denies one more is not seen. A role with only Manage Messages counts as holding Pin Messages, as Discord accepts it. When `pin_message` is refused, the error names the permission, the channel and the server (`the bot lacks Pin Messages in #<channel> on <server> (role or channel setting)`).

## User IDs

Discord uses **snowflakes** (numeric IDs like `184695080709324800`). Enable Developer Mode in Discord settings, then right-click → Copy ID on any user or channel.
