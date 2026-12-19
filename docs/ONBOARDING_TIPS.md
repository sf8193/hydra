# Hydra Onboarding Tips (agent-facing)

> **Last verified:** 2026-07-04 · Claude Code 2.1.201 · macOS 14 (darwin 24.3) · Discord
> **Audience:** a Claude Code agent bringing up a byte on a *non-primary* machine.
> Read before `hydra install`. Each step names the gotcha that cost real debugging time.

## Prereqs
Put [the pinned Bun, tmux and Claude Code](../README.md#prerequisites) on PATH.

## Ordered bring-up

For guided setup on a fresh machine, run `bun install` then `bun cli/hydra.ts init <discord|slack>`. On macOS, install loads the watchdog before preflight. On [Linux with user systemd](../README.md#linux-startup), it enables the watchdog once preflight passes. For a scripted bring-up:

1. **Deps + bridge plugin** — `bun install`; `claude plugin marketplace add anthropics/claude-plugins-official`; `claude plugin install discord@claude-plugins-official` (a fresh config knows only the built-in plugin directory).
   - *Gotcha:* if `$CLAUDE_CONFIG_DIR/settings.json` is a **dangling symlink**, the install fails with an ENOENT on a `.tmp` file. Resolve the symlink target first.

2. **State dir** — create `~/.claude/channels/<platform>/.env` (`DISCORD_BOT_TOKEN` or `SLACK_BOT_TOKEN` + `SLACK_APP_TOKEN`, `CHAT_PLATFORM`, `SPAWN_CWD`, plus optional `DEFAULT_SESSION_CHANNEL` if spawning from Discord DMs).
   - `SPAWN_CWD` **must be an existing directory** — a missing cwd fails every spawn silently.

3. **Onboarding flags** — seed `$CLAUDE_CONFIG_DIR/.claude.json` with `hasCompletedOnboarding`, and `$CLAUDE_CONFIG_DIR/settings.json` with `"skipDangerousModePermissionPrompt": true` (Claude ignores the old `.claude.json` flag `bypassPermissionsModeAccepted` in a config dir it has already run in). `hydra init` writes both; `hydra preflight <platform>` (the CLI, not `preflight.sh`) checks both.

4. **Auth** — set `CLAUDE_CODE_OAUTH_TOKEN` or log in once via `tmux attach`. With the login, a fallback token keeps sessions running when it lapses ([claude-token.md](claude-token.md)). For detached environments that can't read the keychain, set `HYDRA_AUTH=keychain`.

5. **Operator and install** — `bun cli/hydra.ts migrate <platform> --operator <your-user-id>` first (an install with no operator drops every DM), then `bun cli/hydra.ts install <platform> --cwd <existing-dir>`. Fix any preflight errors and rerun `install`. If it reports manual startup, run `hydra up <platform>`.

6. **Verify inbound end-to-end** — do not trust "connected":
   - `grep -E "main bridge connected|running tmux new-session" ~/hydra-<platform>-daemon.log`
   - Send a real message; a spawned session should appear in `hydra list` and greet its thread.
   - *Known failure* (Claude Code ≥ 2.1.199, inline plugins): bridge logs `Channel notifications skipped … inline` → byte replies but **never receives**. Run the plugin marketplace-installed + enabled and omit `--plugin-dir`.

See [reference.md Troubleshooting](reference.md#troubleshooting) for symptom→cause diagnosis.

## One-token-per-daemon
One Discord Application = one bot = one token = one gateway connection. Concurrent machines (laptop / work / VPS) each need their **own** Application + token. Same name/icon is fine; the Application ID and token cannot be shared.
