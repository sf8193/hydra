# OpenCode: a hydra session on OpenCode

`spawn oc-sonnet: topic` starts a session on [OpenCode](https://opencode.ai) running Claude Sonnet. Every Claude and Codex alias works with an `oc-` prefix (`oc-opus`, `oc-haiku`, `oc-sol`, ...), and a session that names no model runs on hydra's spawn default. `spawn-wt oc-sonnet: repo topic` starts one in a worktree. Claude models run through OpenCode's `anthropic` provider and Codex models through its `openai` provider, so OpenCode needs a login for the provider you pick.

It runs in tmux like a Claude session, so `tmux attach -t <name>` shows OpenCode's TUI and you can type in it.

## What works

- Chat: the spawn prompt, then every message in the thread. A message that arrives mid-turn is steered into the running turn, as for Codex.
- hydra's tools (`reply`, `react`, `spawn_session`, ...): they come from hydra's OpenCode plugin, not from an MCP server.
- `resume` in the thread: the new session continues the same OpenCode conversation. Boot recovery and `recover` revive it as they do Claude.
- The reply guard and the context % read OpenCode's own store (`opencode.db`): a turn is over when OpenCode writes its `idle` row.

## What does not (yet)

- `restricted`, `can_only_write_to` and `read_only`: OpenCode cannot limit a session's tools, so hydra refuses them. A specialist with neither runs on OpenCode (`engine = "opencode"` or an `oc-` model) with the operator's access, as on Codex.
- Forking (`fork_from`) and templates (`respawn +f`).
- A spawn with no prompt leaves the TUI on its home screen until the first chat message: OpenCode opens a session it has not seen only when it is given a prompt.

## Setup

1. Install OpenCode 2.6 or later (`curl -fsSL https://opencode.ai/install | bash`). The daemon's or tmux's PATH must find `opencode`, or set `HYDRA_OPENCODE_BIN` to its path.
2. Sign in to the provider your models use, once, in a terminal: `opencode auth login` (Anthropic for `oc-` Claude aliases, OpenAI for `oc-` Codex aliases). hydra's sessions share OpenCode's login and session store (`~/.local/share/opencode`, or `OPENCODE_DB`).

## How a session is launched

- `opencode --standalone --auto -s ses_hydra_<session id> -p <spawn prompt>`: its own private server, permissions auto-approved (as hydra's Claude sessions run), and a session id hydra chooses, so a resume can name it.
- `OPENCODE_CONFIG_DIR=<state dir>/opencode-config` in place of `~/.config/opencode`: it loads only hydra's plugin (`opencode/hydra-bridge.ts`), so your own OpenCode plugins and MCP servers do not start next to it. `OPENCODE_DISABLE_PROJECT_CONFIG=1` keeps a repo's `opencode.json` out for the same reason. The session's shell keeps your real `~/.config` (git, gh).
- The model is set with `OPENCODE_CONFIG_CONTENT`: OpenCode's TUI takes no model flag.
- hydra's session rules go in the session's system prompt on each request (Claude gets them as MCP instructions).
