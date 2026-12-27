# Hydra

Multi-platform chat bridge connecting Claude Code to Discord/Slack via MCP.

## Architecture

```
Discord/Slack Gateway → Daemon → Bridge → Claude Code
```

Import topology: `docs/topology.html` (interactive analysis dashboard) + `docs/topology.mmd` (Mermaid). Regenerate after any import change: `bun scripts/gen-topology.ts`. The generator draws a chosen set of files (the one editorial part: which files, and a line on each), places each by `tierOf` from `scripts/check-layers.ts` and takes the edges from that script's `edges`, so the picture shows the CI gate's tiers and imports.

Flow diagrams: `diagrams/` — Mermaid `.mmd` sources with rendered `.png` for key command flows (spawn, fork, recovery, protocols) and structural topologies (command routing, health checks). See `diagrams/README.md` for conventions. When adding a new command or protocol that routes through multiple daemon layers, add a corresponding flow diagram.

User-facing docs: a feature a person can use (a chat command, a CLI command, a hydra.toml table, a reaction, or something main does when asked, like `bind_session`) gets a row in the README's "Do I need this?" table (when you need it, what to use until then) and a human section that says what it is for. Tool text in `shared/tool-definitions.ts` is for the model, not people: it never counts as the doc.

## Build & Test

```sh
bun build daemon.ts --target bun --outdir /tmp/hb    # daemon
bun build cli/hydra.ts --target bun --outdir /tmp/hb  # CLI
bun build bridge.ts --target bun --outdir /tmp/hb     # bridge
bun scripts/check-owners.ts                           # destructive tmux/git + raw liveness only in owner files (CI gate)
bun scripts/check-rules.ts                            # the rule table: no new branch on a platform or engine name, no I/O in tier 0 (CI gate)
bun scripts/check-clock.ts                            # wall-clock reads only through shared/clock.ts (CI gate)
bun run test                                          # all tests as CI runs them: the pinned bun (.tool-versions), which the daemon runs too, each file isolated, a private tmux server (plain `bun test` refuses: it would reach live sessions)
claude plugin validate mod && claude plugin test mod   # the Claude Code mod (needs claude >= 2.1.287; bun test skips mod/)
```

**While iterating, run only what your edit touches:** `bun run test --changed` (or `--changed=origin/main`), and for a `web/` edit the `web/__tests__/browser-<area>.test.ts` files it affects. Run the full `bun run test` once before review and once on the final commit, not between edits. `--changed` runs only the test files Bun's import graph links to your git changes. It misses files read by path (fixtures, shell scripts, `test-setup.ts`), processes spawned by tests (`cli/hydra.ts`, `tmux`, `sandbox-exec`), and the `web/` page bundle served dynamically to Chrome, which is why you name the browser files yourself and why the full run comes before anything goes live.

In a browser test, wait on what the page did (`until`, `waitFor`; `frames` for layout and scroll to settle), not on the clock. To shorten one of the page's own timers, use `hurry`.

Compile-check all three entry points before committing — they are independent module graphs.

## Key Conventions

- One concern per PR. Split correctness from capability.
- Squash review-fix commits before merge.
- `||` at system boundaries (env reads, user input), `??` internally.
- Outbound messages go through `safeSend` (chunked, error-logged).
- Cross-compilation-unit constants go in `shared/constants.ts`.
- Late-bind runtime reads (functions, not module-scope constants) — see `spawnModel()`, `maxChunkLimit()`.
- No daemon-internal imports in `bridge-tools.ts` (cycle guard).
- Creating a tmux session goes through `tmuxNewSession()` in `infra/tmux-session.ts`; spawning `codex` goes through `codexSpawnEnv()`; shell entrypoints source `scrub-secrets.sh`. Nothing else may — a test pins the exact set of files that do. A tmux server freezes its environment at first launch and hands it to every session for that server's life.
- Claude Code mods: hydra-coupled ones live in `mod/` (tracked); personal ones in `mods.local/<name>/` (gitignored, each a full plugin dir). The daemon copies both to `<state dir>/mods/` at boot and every Claude session loads them via `CLAUDE_CODE_PLUGIN_DIRS` (`infra/mods.ts`). A daemon restart hot-reloads running sessions' mods.
- Capabilities, not names: behaviour that differs by platform or engine is a capability on the gateway (`ChatGateway`) or engine (`EngineAdapter`), never a branch on its name. Outside the folders that own the name (`gateways/`, `engines/`, and those listed in the rule), `scripts/check-rules.ts` (`platform-name-branch`, `engine-name-branch`) refuses new ones; today's are listed there and the list only shrinks.
- Never special-case a specific caller/script by name or initiator string inside shared daemon code. Add a generic parameter (CLI flag, `SpawnOpts` field) the caller opts into instead.

## Invariants

What the code must stay true to that no check catches: it holds only if you hold it. (The ones CI does catch, the tiers, cycles, tier-0 I/O, capability names and dangerous primitives (`check-owners`), are in `scripts/check-*.ts` and are not restated here.)

- **One owner per fact.** Before you define a constant, a text, an id or a check, search for it and import it. Two definitions drift. Record a fact where it is created and never re-derive it at a reader. A state the code cannot act on consistently should not be constructible.
- **No impossible-state code.** Before you add a guard, fallback, retry or error branch, name the log, trace or code path that reaches it. If you cannot, leave it out. If only our own code can cause the error, make it unrepresentable: take no input that could be wrong, build the value in one place, hold the object instead of its id. A guard is allowed only to avoid a panic.
- **Split deciding from acting.** What to do (who may start, what is allowed, what a refusal says, whether to resume) is a value one function returns; another carries it out. In functions: `decideResume` in `app/auto-resume.ts` returns the choice and its caller acts. In layers: the app decides and an engine or gateway turns the decision into its own format and runs it. If an engine file names a policy, a role or a refusal of its own, or a function both chooses and does, split it.
- **Fail closed.** A missing gate, token or config refuses; it never allows.
- **No work at import.** A module defines; the daemon's boot starts. A listener, timer or gateway handler lives in a bind or start function, and `bindDaemon()` (`app/bind.ts`) or `daemon.ts` calls it; never register one at module level. Still at import, on purpose: reads of persisted state (idempotency, revive back-off, specialists, list messages), fills of in-process tables (protocol hooks, modifiers, vitals pruners, the Slack channel-name source), `infra/config.ts`'s gateway and error handlers, and `infra/boot-first.ts`'s first boot step (it must run before the rest of the daemon's modules load). Do not add another without a reason in the PR.
- **Read the clock in one place.** Production code gets the time from `nowMs()` / `nowDate()` in `shared/clock.ts`; a test sets it with bun's `setSystemTime`. `scripts/check-clock.ts` refuses a raw `Date.now` or `new Date()` anywhere else.
- **An exception list only shrinks.** Do not add an entry to a check's list to make it pass without saying why in the PR.
