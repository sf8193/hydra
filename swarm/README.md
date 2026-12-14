# Persona swarm

Simulated users try hydra end to end, the way new users would, and report what was hard, broken or missing.

Each persona (`personas.toml`) gets its own sandbox: a temp folder with its own home, Claude config, hydra state, tmux server and a fresh clone of the branch under test. A `claude -p` agent then plays the persona. It uses hydra through the [local chat](../docs/local-chat.md) and the terminal, and ends with a JSON report.

## Run it

```sh
claude setup-token                      # once; save the token to a file
chmod 600 ~/swarm-token && export SWARM_CLAUDE_TOKEN_FILE=~/swarm-token

bun swarm/run.ts --out /tmp/swarm --personas ana --minutes 15                 # one persona
bun swarm/run.ts --out /tmp/swarm --parallel 5 --minutes 30                   # all of them
bun swarm/run.ts --out /tmp/swarm --dry-run                                   # build the sandboxes, print the commands, start nothing
```

Other flags:

- `--model`: the persona agent's model. The default is `sonnet`.
- `--repo` and `--ref`: what to clone. The default is this checkout and the commit it has checked out. The clone takes committed work only.
- `--keep`: keep the sandbox after the run.
- `--personas-file`: another persona file.

A real run refuses to start without the token file. A dry run does not need it.

## What you get

Each persona writes to `<out>/<persona>/`:

| File | What |
|---|---|
| `report.json` | `goals` (reached yes/partly/no, minutes, steps), `frictions` (what, where, severity, fix), `praise`, `attention` (each moment the persona spent attention: what, minutes, kind, how hydra could have absorbed it), `org_gaps` (power user only), plus `transcripts` and `run` (model, minutes, timed out, agent cost) |
| `error.json` | Written instead of `report.json` when the agent gave no valid report, with the reasons |
| `agent.jsonl` | The agent's stream (`--output-format stream-json`). `agent-final.jsonl` holds the follow-up that asks for the report when time ran out |
| `chat.jsonl`, `daemon.log`, `main.log` | The local chat history, hydra's daemon log and main's log, copied out before the sandbox is deleted |
| `prompt.md`, `setup.log`, `run.log`, `sandbox.sb` | The prompt the agent got, the setup commands' output, the runner's own log, and the sandbox-exec profile it ran under |

When time runs out, the runner stops the agent. It then resumes the agent once, for up to 4 minutes, to ask for the report. It does the same when the final message is not a valid report.

## What it costs

There are two costs per persona run: the persona agent itself (Sonnet by default) and the Claude sessions the persona's hydra starts (main and any spawns). Both sign in with the setup token, so they use the plan's quota. `run.agent_cost_usd` is the agent's share at API prices. The hydra sessions' share is not measured.

## What the sandbox walls off, and what it does not

Everything that runs in a sandbox runs under macOS `sandbox-exec`, with a profile the runner writes for that sandbox (`sandbox.sb`). This covers `bun install`, `hydra init`, `hydra up`, and the daemon, tmux server and sessions it starts. It also covers the persona agent and every command it runs. Profiles do not nest, so nothing inside can loosen it.

The runner clones hydra before anything runs in the sandbox. That way, nothing inside needs to read your repo.

A sandbox folder (`/tmp/hydra-swarm-*`) has two parts:

- **`box/`** is the only place the sandbox can write.
- **The rest** holds the runner's own records: the profile, its pid, and the process groups it started.

**Walled off:**

- **Writes.** Nothing can be written outside `box/`, except terminals and `/dev/null`.
- **Reads of your home.** Nothing under your home folder can be read except the toolchain: `~/.asdf`, `~/.npm-global` and `~/.bun`. That covers credentials (`~/.ssh`, `~/.config/*`, `~/.docker`, `~/.claude`), your repos and their `.env` files. The token file and `/Library/Keychains` are denied too.
- **The keychain.** Its services are unreachable. `security find-generic-password` finds nothing.
- **Launching apps.** `open` and LaunchServices are blocked. An app would run outside the sandbox. `osascript`, `osacompile`, `shortcuts` and `automator` cannot run.
- **Unix sockets.** Only sockets inside `box/`, plus name lookup, can be reached. Your tmux server and your hydra daemons' sockets cannot.
- **Localhost over IPv4.** Only the sandbox's own two ports can be reached at `127.0.0.1`: its local chat (`LOCAL_CHAT_PORT`) and one for the persona's project (`PORT`).
- **Signals.** Nothing can signal a process outside its own sandbox.
- **SSH.** `GIT_SSH_COMMAND` uses no ssh config, agent or key.

**Proof, run inside the wrapper:**

- `ssh -T git@github.com` fails. With host-key checks off, GitHub answers "Permission denied (publickey)".
- These are all denied: `touch ~/x`, `cat ~/.config/graphite/user_config`, `cat ~/.docker/config.json`, `cat ~/trading/hydra/.env`, and the token file.
- `open` of a compiled `.app` fails, and the app writes nothing.
- A connection to another localhost port fails.
- `claude -p` still signs in with the token and runs Bash.

**Not walled off:**

- **Localhost over IPv6.** `::1` and `::ffff:127.0.0.1` reach every local service of yours, which gets around the IPv4 rule. A Seatbelt rule that closes IPv6 also turns off the IPv4 localhost rule (tested on this Mac), so it is left open.
- **The outside network.** It is fully open: Claude's API, any host on the internet, and your tailnet's hosts. Nothing in the sandbox holds a credential of yours. A service that trusts the network position alone could still be reached. Other addresses of this Mac, such as its LAN IP, are open too, so a service of yours listening on all interfaces can be reached that way.
- **Reads outside your home.** `/etc`, `/Applications`, `/tmp` (other users' temp files included) and `/opt/homebrew` stay readable.
- **Apple Events.** This is accepted as a known gap. macOS does not enforce `appleevent-send` for this sandbox. A program the persona compiles can still send Apple Events to running apps. What those apps do is limited by macOS's own consent:
  - Tested: asking Finder to open an app is refused ("privilege violation").
  - Tested: asking Terminal to run a command is refused ("not authorized").
  - Not tested: other apps your terminal app holds Automation consent for.
- **Preferences and the clipboard.** `defaults write` reaches `~/Library/Preferences` through the preferences service, so it can create or change your preference files. `pbcopy` and `pbpaste` read and overwrite your clipboard.
- **Your terminals.** The sandbox's own tmux must open new terminal devices (`/dev/ttys*`), and a sandbox cannot tell those apart from yours. So it can write text to, and read from, a terminal window of yours. The kernel refuses typing into a terminal that is not the process's own (TIOCSTI), so it cannot run a command there.
- **A process that leaves its group.** One that calls `setsid` survives teardown. It stays inside the profile's walls, and teardown logs any process that still has the sandbox's `HOME`.
- **Deliberate tricks at teardown.** Teardown checks that the tmux socket is a real socket inside `box/`, then stops that server. A persona that swaps the path for a link between the check and the stop can make it stop another tmux server, yours included. A reviewer's loop managed this in about 9% of teardowns. Do not leave other tmux servers running during a swarm you don't trust.
- **Your account.** It all runs as your user, with your uid. Real separation needs a second macOS user or a VM.
- **Hydra features that start their own sandbox-exec.** These cannot start: a nested `sandbox_apply` fails with "Operation not permitted". That means a restricted specialist's listed MCP servers, and Claude Code's own bash sandbox if it is turned on. A persona that hits this is meeting the test machine, not hydra.
- **`ps` and other setuid programs.** A sandbox cannot run a setuid program, and `ps` is one. Inside, hydra cannot read the process table. Its vitals and the CLI's pid checks fail, and so does whatever tracks a job or Codex process by pid (unverified: schedule runs may never settle). A friction about schedules or process status may come from this.

## Safety rules

- **Fresh state.** The sandbox gets its own `HOME`, `CLAUDE_CONFIG_DIR`, `HYDRA_STATE_DIR`, `SPAWN_CWD`, `TMUX_TMPDIR`, `GH_CONFIG_DIR`, `TMPDIR`, bun cache, and two free ports (`LOCAL_CHAT_PORT`, `PORT`). The runner refuses a sandbox whose Claude config or state dir resolves into your `~/.claude`, or when `HOME` is unset. A daemon syncs its bridge plugin into its config dir, so a shared config dir would take over your live sessions.
- **No operator variables.** The environment drops every `HYDRA_*`, `CLAUDE*`, `DISCORD_*`, `SLACK_*`, `GH_*`, `GITHUB_*`, `TMUX*`, `GIT_*`, `ANTHROPIC_*`, `OPENAI_*` and `CODEX_*` variable, and `SSH_AUTH_SOCK`. `gh` is logged out. The system gitconfig, which holds the keychain credential helper, is skipped. The clone has no remote. The persona's project pushes to a local bare repo.
- **Shims on PATH.** `launchctl`, `sudo` and `open` do nothing. `hydra` reads "command not found" until `hydra install` puts the clone's CLI on the sandbox's `~/.local/bin`; your installed `hydra` runs your live checkout. `HYDRA_NO_LAUNCHD=1` is set as well.
- **Teardown.** When a run ends, fails, times out, or the runner gets SIGINT, SIGTERM or SIGHUP, the runner tears the sandbox down. Before it waits on anything, so a second Ctrl-C cannot cut it short, it does three things:
  - It sends SIGKILL to each process group it started in the sandbox. That covers the persona agent and every setup command, each started as its own group.
  - It stops the sandbox's tmux server through its socket, only if that is a real socket inside `box/`. A planted link to another server is ignored.
  - It takes the token out of the output files.

  It then logs any process still carrying the sandbox's `HOME` and deletes the folder. It finds those processes by their environment, so it never kills them, because a match there is not proof. It never kills by command line, and never touches the default tmux server.
- **After a crash.** A SIGKILL or power loss skips teardown. The next run checks `/tmp/hydra-swarm-*` at start. For each sandbox whose runner is gone, it kills the process groups that runner recorded and stops the tmux server as above, then deletes the folder. A group counts only if its leader still carries that sandbox's `HOME`. A process that left its group, and whose tmux server is gone, survives this.
- **The token.** It is passed to the agent as `CLAUDE_CODE_OAUTH_TOKEN`. Hydra gets it as `HYDRA_FALLBACK_OAUTH_TOKEN` in the clone's `.env` (mode 600), which hydra reads next to the state `.env`. `hydra init` refuses to run over an existing state `.env`, which is why the clone's is used. The runner never logs it. If an agent prints it, the runner replaces it with `<token>` in every output file.
