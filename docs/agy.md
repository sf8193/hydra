# agy: Google's models in a hydra session

`spawn neon: topic` starts a session on Google's Antigravity CLI (`agy`) and Gemini 4 Neon. The aliases are `neon`, `carbon`, `hydrogen`, `argon` and `flash` (Gemini 3.8 Flash), and a session that names no model runs on Hydrogen ([which model](#which-model)); any `gemini-*` id agy accepts also selects it. `spawn-wt neon: repo topic` starts one in a worktree. A specialist may run on it (`engine = "agy"` or `model = "neon"`) unrestricted; `restricted` and `can_only_write_to` are refused, because agy cannot limit what a session reaches.

It runs in tmux like a Claude session, so `tmux attach -t <name>` shows it and you can type in it.

## Which model

Strongest first:

| alias | model id | pick it when |
|---|---|---|
| `carbon` | `gemini-4-carbon-high` | The hardest long, multi-step work, where cost matters less. Listed under Ultra for Antigravity. |
| `neon` | `gemini-4-neon-high` | Precise multi-file edits, or reading documents and spreadsheets closely. Needs AI Pro or Ultra on Antigravity. |
| `hydrogen` (default) | `gemini-4-hydrogen-high` | Everyday coding, parallel workers and verifiers, quick data or SQL chores: fast and cheap. Needs AI Pro or Ultra on Antigravity. |
| `flash` | `gemini-3.8-flash-high` | Only to rerun the previous default: it is the older generation. |

Start on hydrogen (the default) for most work; move up to neon for careful edits, naming and documents, and to carbon for the hardest, longest work.

Argon is deprecated: from 2026-12-15 Google routes API requests for Argon to Carbon at Carbon's price. What agy does with `argon` after that date is unverified, so use `carbon`.

The ranking and the "pick it when" calls are hydra's guidance, read from Google's published positioning (checked 2026-12-04), not hydra's own benchmarks. Each alias pins the `-high` thinking level. `agy models` can list fewer models than a login can run, so a model missing there may still start. Checked 2026-12-04 against Google's [models page](https://aistudio.google.com/docs/models) and its posts on [Hydrogen](https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen/), [Neon](https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/), [Carbon](https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-carbon-now-available/) and [Argon](https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-argon/).

## Setup

1. Install agy (`curl -fsSL https://antigravity.google/cli/install.sh | bash`; it lands in `~/.local/bin`, which the daemon's PATH needs, or set `HYDRA_AGY_BIN`).
2. Give it a login. Either sign in once by running `agy` (a Google account; the free "Starter" plan has no Neon or Hydrogen, AI Pro or Ultra does), or put a Gemini API key (paid tier) in `<state>/agy-api-key`, mode 0600. With the file, every agy session runs in API-key mode; without it, on agy's own login.
3. Each launch makes sure `~/.gemini/config/mcp_config.json` has a `hydra` server (the tool server Codex uses) and `~/.gemini/config/hooks.json` has a `hydra` hook group. In your own agy runs the hook does nothing, and `/mcp` lists the `hydra` server as failed ("DAEMON_SOCK and HYDRA_SESSION_ID required"): harmless.
4. With `[agy] link_claude = true` in hydra.toml (off by default, since `~/.gemini` is shared with your own agy runs; switched off again, the next launch removes the links in hydra's ledger that are still its own, including identical links you made that it recorded; while hydra.toml has not loaded, a launch neither links nor removes), each launch also gives agy your Claude skills and `CLAUDE.md`, since agy does not read `~/.claude`: every `<Claude config folder>/skills/<name>` with a `SKILL.md` (the folder is `CLAUDE_CONFIG_DIR`, else `~/.claude`) is linked as `~/.gemini/config/skills/<name>`, and `~/.gemini/GEMINI.md` is linked to its `CLAUDE.md` unless one of agy's other global rules files exists (`~/.gemini/AGENTS.md`, `~/.gemini/config/GEMINI.md`, `~/.gemini/config/AGENTS.md`, `~/.gemini/config/rules`). That list comes from agy's built-in `agy-customizations` skill (agy 1.5.27: `~/.gemini/config/` is the global root, `GEMINI.md` and `AGENTS.md` are rules files) and the agy team's notes; only `~/.gemini/GEMINI.md` was checked with `agy -p`, so re-check the list after an agy upgrade. hydra records each link it makes in `~/.gemini/config/hydra-links.json` and touches only those: a name that is already there is left alone (unless it is already exactly the link hydra would make: hydra then records it as its own, which also recovers a lost ledger), a link of hydra's that you delete comes back at the next launch (to keep agy from one skill, put your own file or link at its name, or switch linking off), a link to a Claude skill that is gone is removed (and its `GEMINI.md` link once `CLAUDE.md` is gone or agy has another rules file), and its links follow the Claude config folder if that moves. Each link made or removed is logged. A skill only nested a level deeper (`skills/<group>/<name>`) is not linked: agy reads one level, so give it a top-level link in the Claude skills folder. agy reads at most 24KB of `GEMINI.md` and does not follow Claude's `@path` imports (it expands only `@[label](path)`). These are live links: an agy edit to a linked skill or to `GEMINI.md` (agy's `/learn` writes both, and hydra runs agy without its edit prompts) changes the Claude file.

## How it works

- **Messages in:** there is no channel into agy, so hydra pastes each message into the pane (a bracketed paste, then Enter, one at a time per session) and waits for the pane to show it. agy queues a message that arrives mid-turn. A message the pane never shows is reported as a non-retryable rejection: it may have been sent, and a retry could paste it twice.
- **Tools out:** reply, react, send_to_thread and the rest are MCP tools of the `hydra` server.
- **Turn end, answer, tokens:** agy's hook (`engines/agy-hook.ts`) records the conversation and working/idle in `<state>/agy-sessions/<session>.json`; the turn's answer and token counts come from agy's transcript (`~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/`).
- **Resume:** `resume`, `recover` and boot recovery (`HYDRA_AUTO_RECOVER=1`) continue the conversation with `agy --conversation <id>`, as they do a Claude session's: under the same name while nothing else holds it, told only that it was restarted and its new session id. Boot recovery leaves a session idle over a day dead and lists it, as it does Claude's. A daemon restart leaves the tmux pane running, so it needs none. `respawn` starts a fresh conversation that reads the thread.

## Limits

- `fork_from`, `read_only` and templates (`+f`) are refused.
- Run one hydra daemon per user: agy's MCP and hook entries (`~/.gemini/config`) point at the checkout that launched last, and hydra's skill and `GEMINI.md` links at the Claude config folder that launched last, so a second daemon would repoint a running session's hook, and two daemons linking at once can leave skill links that hydra no longer tracks.
- The pane check for a delivered message proves the paste reached the pane, not (for a short message) that Enter sent it.
- Context percent assumes a 1,048,576-token window for every Gemini model, and token spend leaves out thinking tokens: unverified.
- agy's first-run screens (colour scheme, terms, data sharing) are answered once by hand; the launch trusts each session's folder through `--settings`, which agy does not save.
