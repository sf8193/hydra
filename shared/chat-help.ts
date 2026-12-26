// What `help` in chat prints, and what the web page's message box offers after `/`: one list, so neither falls behind. Pure.

export const helpText = (decisions: boolean): string => [
    '**Help / Commands**',
    '',
    '**Channel** (work anywhere):',
    '• 🚀 `spawn: <topic>` — new session in its own thread',
    '• 🚀 `spawn <model>: <topic>` — spawn with model (sonnet, haiku, fable, fable-5-1, fable-5-2, etc)',
    '• 🚀 `spawn-wt: <repo> <topic>` — spawn in a git worktree',
    '• 🎯 `review:` / `fix:` — templated session (`<template> <model>: topic`) · 📋 `templates`',
    '• 📊 `list sessions` — show all running sessions',
    '• 📜 `history` — show completed session history',
    '• ☠️ `kill session: <name>` — terminate a named session',
    '',
    '**Thread** (inside a session thread):',
    '• ⌨️ `keys <text>` — type text + Enter into the session (CC slash commands, etc.)',
    '• ⚡ `! <message>` — interrupt current work, then deliver',
    '• 🤝 `handoff [model][: note]` — hand off to a fresh session with optional model/note (also works in main)',
    '• 🍴 `fork` / `fork: <focus>` / `fork <model>: <focus>` — fork with optional model override',
    '• 🍽️ `forks` — list forks from this thread · `fork-e` — a fork that ends when idle',
    '• ☠️ `kill` — kill this session',
    '• 🧨 `kill!` / `kill --cascade` — kill this session (same as `kill`)',
    '• 💀 `destroy` — permanently delete this thread + anchor (Discord only)',
    '• 💀 `kill +d` / `kill +destroy` — kill this session, then delete the thread',
    '• 👂 `listen` / 🔇 `unlisten` — hear every message / only tags, replies and messages starting with its name',
    '• ⏸️ `pause` / ▶️ `unpause` — mark as paused (messages still arrive; `keys` is blocked)',
    '• ✅ `allow` / `deny` — answer this session\'s newest permission prompt (or press its buttons) · `approve` / `reject` a plan',
    '• 📸 `peek` / `peek <name>` — screenshot the tmux pane',
    '• 📈 `usage` — context %, messages, runtime',
    '',
    '**Multi-agent** (thread):',
    '• 🔨 `build [N] [model:] [task]` — implement + review cycle',
    '• ⚔️ `review [N] [model:] [+mods] [topic]` — verdict-driven review, up to N rounds (default/max 20)',
    '   ↳ private lenses are automatic (including `/ponytail review`); force: `+readability`/`+r` · `+security`/`+s` · `+ponytail`; opt out: `+no-ponytail`/`+np` · `+no-lenses`/`+nl`; `+subagent` skips the critic · `+no-fallback` cancels on critic death · `+owner-prompted`/`+op` the owner first posts its reading, with the reviewer\'s prompt attached (reply to change it, `approve`, `cancel`, or it starts in 5 min) · `+owner-prompted!`/`+op!` the owner posts the same, but the review starts as soon as it is posted: no wait, nothing to answer',
    '• 🔬 `spike [topic]` — single-agent deep investigation (checkpoints → decide done → report)',
    '• 🧭 `delegate [N] [model:] [task]` — this session plans steps, a builder does each, it checks and commits (`delegate!`: one builder, no steps)',
    '• 🚫 `kill build` / `kill review` / `kill spike` / `kill delegate`',
    '',
    '**Recovery** (thread, or channel for `recover`):',
    '• ⏯️ `resume` — reconnect with full context (--resume)',
    '• 🔁 `respawn` — fresh session, reads thread history',
    '• 🔮 `recover [name]` — revive dead sessions from a crash (`recover idle`: those boot recovery left dead as idle)',
    '',
    '**PR watching** (thread):',
    '• 👁️ `watch [pr-url]` — auto-detect or specify PR to watch (`+green` also posts when CI goes green)',
    '• 🙈 `unwatch <pr-url>` · 📡 `watches` — list watched PRs' + (decisions ? ' · 🧭 `decisions` — list decisions waiting on you' : ''),
    '',
    '**Daemon:**',
    '• 💚 `health` · 🧩 `protocols` · 🔌 `reconnect` · 🔄 `restart`',
    '• 📋 `help` / `commands` — this list; by goal: docs/commands.md',
].join('\n')

export type ChatCommand = { /** What is typed before anything of the writer's own. */ word: string; syntax: string; about: string }

/** Each command the help names, once; a variant of `kill` is left to be typed. Lines that are not bullets explain the one above. */
export function chatCommands(): ChatCommand[] {
  const out = new Map<string, ChatCommand>()
  for (const line of helpText(false).split('\n')) {
    if (!line.startsWith('• ') || line.includes('(Discord only)')) continue
    for (const part of line.split(' · ')) {
      const [names = '', about = ''] = part.split(' — ')
      // A template starts a session only outside a live one; typed in a chat, `review:` would review it.
      if (about.startsWith('templated')) continue
      for (const [, syntax] of names.matchAll(/`([^`]+)`/g)) {
        const word = syntax!.split(/[<[]/)[0]!.trim(), key = word.replace(/:$/, '')
        if (!/^kill(!| [-+])/.test(word) && !out.has(key)) out.set(key, { word, syntax: syntax!, about })
      }
    }
  }
  return [...out.values()]
}
