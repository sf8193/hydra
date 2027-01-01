# Optional: a fallback Claude token, so a lapsed login does not hold sessions up

Claude sessions sign in with the operator's claude.ai login, which is kept in the keychain. That login ends from time to time. Without a fallback, a session that hits the end stops at a login screen, and hydra posts a `🔑 login expired` alert until someone signs in again.

With a fallback token set, hydra does not wait for a sign-in. The login stays first, because it is the only sign-in with every feature. When the login is gone, hydra signs sessions in with a one-year token from `claude setup-token`:

- **At each launch** (main, chat spawns, `hydra spawn`, specialists, handoff successors, revived and recovered sessions, schedule runs), hydra checks the login's status (`claude auth status`; the daemon reuses a reading for up to a minute). If the login holds for at least another 5 minutes, the session signs in with it. If not, the session gets the fallback token. If the status cannot be read, the session takes the login: should the login be gone, the session stops on it and is moved, as below.
- **Restricted and write-confined specialists never take the fallback.** Their launches keep only the allowlisted part of the state `.env`, and the token would be readable from their shell. They sign in with the login, and on a lapse they wait for a renewal, as they do without a fallback.
- **When a running session stops on a lapsed login**, hydra relaunches it in its thread. The conversation is resumed where it can be, and otherwise the session starts fresh and reads the thread. The relaunched session signs in with the fallback. A resumed one gets its lost message again when that is safe (the failed turn ran no tool), and is told to go on when it is not. One 🔑 note in main lists the sessions moved and how. No one has to sign in for the session to go on.

  A login that has stopped a session can still read as valid (revoked rather than ended). So when hydra moves a session it reads the status once, and every launch the daemon makes takes the fallback while the status still shows that same login. Main, which the CLI starts, does not see this; `hydra preflight` shows which sign-in main would take.
- **When the login is back** (the status shows a renewed login), hydra relaunches every session on the fallback onto it, through the same resume, at a moment the session is not in a turn and owes no reply. That covers the sessions it moved and those that started on the fallback (a spawn, a successor or a revive while the login was gone). One 🔑 line in main names them.
- **When a session on the fallback stops on its sign-in**, the fallback failed (the token was revoked or has ended), not the login. Hydra records each session's sign-in at its launch, so it alerts for that session, saying the fallback did not sign in, and neither moves it nor treats the login as lapsed. When every session in the alert stopped on the fallback, the alert's first line says the fallback token did not sign in, not that the login expired. Once the login is back, hydra relaunches that session onto it as above.
- **When the move fails** (the relaunch fails, or a session moved back onto the login stops again within 30 minutes of its move), hydra alerts as it does without a fallback, and says why.

## An API key comes first

If `ANTHROPIC_API_KEY` is set where hydra runs (the state `.env` or the daemon's environment), every Claude launch signs in with it, and neither the login nor the fallback is used. That is the order Claude Code itself follows. Restricted and write-confined specialists get it too: it is on the allowlist, where the fallback token is not. Hydra hands the key to each session by a 0600 file, so a tmux server that was already running does not matter. A session on the key that stops on its sign-in alerts, saying the API key did not sign in; it is not moved to the fallback.

## Remote machines

A [remote host](../README.md#remote-hosts) has a Claude login of its own. A session there signs in with the first of these that it can:

1. that machine's `ANTHROPIC_API_KEY`;
2. that machine's claude.ai login, while it holds;
3. that machine's `HYDRA_FALLBACK_OAUTH_TOKEN`;
4. the daemon's `HYDRA_FALLBACK_OAUTH_TOKEN`. The daemon asks the machine first, and sends the token only when it has neither a key nor a token of its own and its login does not hold.

Set the first and third in that machine's shell or in its state `.env` (`~/.hydra/host/<name>/.env`), and restart `hydra host connect`. A variable set in the shell wins over the file.

A lapse on one machine is that machine's alone. The alerts and notes name it (`Claude login on mini2 expired`), only its sessions move to the fallback, and they move back when its own login is renewed.

## What a session on the fallback goes without

- **claude.ai connectors** (Gmail, Drive, Slack and the like set up on claude.ai). MCP servers set up locally (`.mcp.json`, `claude mcp add`, hydra.toml) still work.
- **Remote Control.**

These limits are Claude Code's. See [Authentication](https://code.claude.com/docs/en/authentication). They last until the login is back: run `/login` in any session, or `claude` and then `/login` in a terminal with hydra's `CLAUDE_CONFIG_DIR`. Claude Code's documentation says `/login` in a session signed in by the token switches that session to the new login. The login is kept for later launches, and hydra moves the other sessions back as above.

The switch to the fallback is silent apart from the 🔑 note. `hydra preflight <platform>` says which sign-in a launch takes now, and warns when the login has less than 3 days left.

## Set it up

1. In a terminal, run `claude setup-token`. It needs a Pro, Max, Ultra, Team or Enterprise plan. Copy the token it prints. It is not saved anywhere else, and it lasts one year.
2. Add it to the state `.env` (`~/.claude/channels/<platform>/.env`, or `$HYDRA_STATE_DIR/.env`) as `HYDRA_FALLBACK_OAUTH_TOKEN`:

   ```
   HYDRA_FALLBACK_OAUTH_TOKEN=<the token>
   ```

   Do not use `CLAUDE_CODE_OAUTH_TOKEN`. Claude reads that variable ahead of the login on every launch, so every session would lose its connectors. With the fallback set, launches on the login unset `CLAUDE_CODE_OAUTH_TOKEN`, and preflight warns if it is set too.
3. Restart main and the daemon:

   ```bash
   hydra down <platform> && hydra up <platform>
   ```

   `hydra preflight <platform>` now reports `Claude sign-in: the claude.ai login, until <date>`, or the fallback if the login is gone.

### Where the token is kept

The token is stored in `.env` (mode 0600). Hydra takes it out of every environment it starts, so no session sees `HYDRA_FALLBACK_OAUTH_TOKEN`. A launch on the fallback gets it as `CLAUDE_CODE_OAUTH_TOKEN`, through a 0600 file, never on a command line. A session's file is in `<state>/session-tokens/`, and its pane deletes the file before Claude starts. Main's file is `<state>/.byte-token`, which main's launch line also deletes once it has read it. The login's status is read with no token in the probe's environment.

## Renew

The token lasts one year, and nothing warns before it ends. Run `claude setup-token` again, replace the value in `.env`, and run `hydra down <platform> && hydra up <platform>`. If the login was gone when the old token ended, sessions on the fallback stop, and hydra alerts for them, saying the fallback did not sign in. Once the login is back, hydra relaunches them onto it. To put them on the new token sooner, relaunch each one: `kill`, then `respawn` in its thread.

## Main

Main is started by the CLI, not the daemon, so hydra cannot relaunch it mid-session. Main takes its sign-in at each start (`hydra up`, or the watchdog reviving it). If main's login lapses while it runs, the alert works as it does without a fallback: reply `login`, or run `hydra down <platform> && hydra up <platform>` to start main again on the fallback.

## Undo

Delete the `HYDRA_FALLBACK_OAUTH_TOKEN` line from `.env`, then run `hydra down <platform> && hydra up <platform>`. Launches go back to what they did before: no status check, and nothing unset or exported. Sessions on the fallback keep it until their next launch.
