import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs'
import { join } from 'path'
import { execFile, execSync } from 'child_process'
import { homedir } from 'os'
import { gateway, STATE_DIR, PLATFORM } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { emojiOfName } from '../../sessions/anchor-state.js'
import { transport } from '../../sessions/bridge-transport.js'
import { doSpawnSession, killSession } from '../session-lifecycle.js'
import { safeSend } from '../../infra/util.js'
import { decisionsEnabled } from '../../infra/hydra-config.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { occupied } from '../../sessions/occupancy.js'
import { debouncedRefreshListDisplay } from './status.js'
import { getActiveRuns } from '../protocol-runner.js'
import type { SpawnTemplate } from '../templates.js'
import { buildTemplateSpawnOpts, runTemplateAction } from '../templates.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import type { ProviderId } from '../../engines/engine-adapter.js'
import { nowDate, nowMs } from '../../shared/clock.js'

const RESTART_PENDING_FILE = join(STATE_DIR, 'restart-pending.json')

export async function resolveSpawnTarget(msg: InboundMessage): Promise<string> {
  let chatId = msg.channelId
  if (msg.isThread) {
    const resolvedThreadId = registry.resolveThreadId(msg)
    const staleId = registry.getByThread(resolvedThreadId)
    if (staleId && registry.has(staleId)) {
      const staleInfo = registry.get(staleId)!
      if (occupied(occupancy(staleInfo))) {
        // Live session already owns this thread: reusing resolvedThreadId as chatId
        // would just re-enter it (doSpawnSession treats an already-thread chatId as
        // "reuse this thread"). Redirect to its parent channel instead. If that's
        // unset (anchorChannelId backfill can fail, see session-lifecycle.ts), fall
        // back to msg.channelId — but only when msg.channelId is itself distinct from
        // the live thread (e.g. spawn triggered from the thread's parent channel).
        // When msg.channelId IS the live thread (the in-thread-retry case this guard
        // exists for), that fallback would silently reproduce the bug, so abort instead.
        const redirectTo = staleInfo.anchorChannelId ?? (msg.channelId !== resolvedThreadId ? msg.channelId : undefined)
        if (!redirectTo) throw new Error(`thread has a live session (${staleInfo.tmuxName}) — kill it first or spawn in a new thread`)
        await safeSend(msg.channelId, `Thread already has a live session (**${staleInfo.tmuxName}**). Spawning in a new thread instead.`, { replyTo: msg.id })
        chatId = redirectTo
      } else {
        chatId = resolvedThreadId
      }
    } else {
      chatId = resolvedThreadId
    }
  }
  return chatId
}

function friendlySpawnError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('not a git repo') || msg.includes('not a git repository'))
    return `${msg}\n_Check that the target directory exists and is a git repository under \`$SPAWN_CWD\`._`
  if (msg.includes('SPAWN_CWD') || msg.includes('no such file or directory') && msg.includes('cwd'))
    return `${msg}\n_Set \`SPAWN_CWD\` in the daemon environment to the working directory for sessions._`
  if (msg.includes('failed to spawn tmux') || msg.includes('tmux: command not found'))
    return `${msg}\n_Is tmux installed? Try: \`brew install tmux\`_`
  if (msg.includes('thread has a live session'))
    return `${msg}\n_Kill the existing session first (\`kill\` in the thread), or \`spawn:\` in a different channel._`
  if (msg.includes('worktree') && (msg.includes('already exists') || msg.includes('EEXIST')))
    return `${msg}\n_A stale worktree may exist. Check with: \`git worktree list\`_`
  if (msg.includes('Cannot fork') || msg.includes('PM claude session ID not found'))
    return `${msg}\n_The PM session must be connected before forking. Try again after the PM bridge reconnects._`
  return msg
}

async function spawnAndNotify(
  msg: InboundMessage,
  topic: string,
  template?: { name: string; template: SpawnTemplate },
  model?: string,
  engine?: ProviderId,
): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🚀').catch(() => {})
  const label = template?.name ?? null
  const resolvedModel = model ?? template?.template.model
  const spawnOpts = {
    ...(template && buildTemplateSpawnOpts(template.name, template.template, model)),
    ...(!template && { trigger: 'spawn:', ...(model && { model }) }),
    ...(engine && { engine }),
    initiator: msg.authorUsername,
  }

  try {
    const chatId = await resolveSpawnTarget(msg)
    const result = await doSpawnSession(topic, chatId, msg.id, spawnOpts)

    if (label || resolvedModel) {
      const parts: string[] = []
      if (label) parts.push(`**${label}** template`)
      if (resolvedModel) parts.push(`model \`${resolvedModel}\``)
      process.stderr.write(`daemon: ${label ? `template "${label}" ` : ''}spawned ${result.name} for: ${topic}${resolvedModel ? ` (model: ${resolvedModel})` : ''}\n`)
      void safeSend(result.threadId, `_Using ${parts.join(' · ')}_`)
    }

    if (template?.template.action) {
      try {
        await runTemplateAction(template.template.action, result.threadId, result.sessionId, topic)
        process.stderr.write(`daemon: template action: started ${template.template.action} for ${topic}\n`)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        process.stderr.write(`daemon: template action "${template.template.action}" failed: ${errMsg}\n`)
        void safeSend(result.threadId, `_Action **${template.template.action}** failed: ${errMsg}_`)
      }
    }

    if (msg.isDM) {
      const e = emojiOfName(result.name)
      const suffix = label ? ` (${label})` : ''
      const base = (result.url && !gateway.canThreadInDM)
        ? `Spawned ${e} \`${result.name}\`${suffix} — ${result.url}`
        : `Spawned ${e} \`${result.name}\`${suffix}`
      const reply = `${base}\nView in any terminal: \`tmux attach -t ${result.name}\``
      await safeSend(msg.channelId, reply, { replyTo: msg.id })
    }

    const mainBridge = transport.get('main')
    if (mainBridge) {
      const labelSuffix = label ? ` (${label})` : ''
      const modelSuffix = resolvedModel ? ` [${resolvedModel}]` : ''
      transport.sendToBridge(mainBridge, {
        type: 'notification',
        content: `[system] Spawned ${emojiOfName(result.name)} \`${result.name}\`${labelSuffix}${modelSuffix} for: ${topic}${result.url ? ` — ${result.url}` : ''}`,
        meta: { chat_id: msg.channelId, message_id: msg.id, user: 'system', user_id: 'system', ts: nowDate().toISOString() },
      })
    }

    debouncedRefreshListDisplay()
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`daemon: spawn failed: ${rawMsg}\n`)
    const friendlyMsg = friendlySpawnError(err)
    await safeSend(msg.channelId, `Spawn failed: ${friendlyMsg}`, { replyTo: msg.id })
  }
}

export async function handleSpawnIntercept(msg: InboundMessage, topic: string, model?: string, engine?: ProviderId): Promise<void> {
  // Also parse --codex flag from topic (fallback for non-prefix usage)
  let resolvedEngine = engine
  let cleanTopic = topic
  if (!resolvedEngine && /\s*--codex\b/.test(topic)) {
    resolvedEngine = 'codex'
    cleanTopic = topic.replace(/\s*--codex\b/, '').trim()
  }
  await spawnAndNotify(msg, cleanTopic, undefined, model, resolvedEngine)
}

export async function handleTemplateSpawn(msg: InboundMessage, templateName: string, topic: string, template: SpawnTemplate, model?: string): Promise<void> {
  if (!topic.trim()) {
    await safeSend(msg.channelId, `_\`${templateName}:\` needs a topic — e.g. \`${templateName}: describe the task\`_`, { replyTo: msg.id })
    return
  }
  await spawnAndNotify(msg, topic, { name: templateName, template }, model)
}

export async function handleKillIntercept(msg: InboundMessage, name: string): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '☠️').catch(() => {})
  let target: ReturnType<typeof registry.get>
  for (const s of registry.values()) {
    if (s.tmuxName === name || s.topic.toLowerCase() === name.toLowerCase()) {
      target = s
      break
    }
  }
  if (!target) {
    await safeSend(msg.channelId, `No session found matching "${name}"`, { replyTo: msg.id })
    return
  }
  await killSession(target, 'session ended', { ended: 'killed' })
  await safeSend(msg.channelId, `Killed session **${target.tmuxName}**`, { replyTo: msg.id })
  debouncedRefreshListDisplay()
}

export async function handleRestartIntercept(msg: InboundMessage): Promise<void> {
  // The background `hydra restart` below would refuse and say so only to /dev/null. Ask the build on disk first (a daemon that was
  // running before a pull has the old build's checks in memory), without blocking the gateway while `bun` starts.
  // `restart +force` goes on past runs in progress, which `hydra restart` otherwise names and refuses (cli/lifecycle.ts).
  const hydraCli = join(import.meta.dir, '..', '..', 'cli', 'hydra.ts')
  const force = /\+force\b/.test(msg.content)
  const dryRun = await new Promise<string | undefined>(resolve => {
    execFile('bun', [hydraCli, 'restart', PLATFORM, '--dry-run', ...(force ? ['--force'] : [])], {
      timeout: 30_000,
      env: { ...process.env, PATH: `${homedir()}/.asdf/shims:${homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` },
    }, (err, _out, stderr) => resolve(err ? (String(stderr).trim() || err.message).slice(0, 1500) : undefined))
  })
  if (dryRun !== undefined) {
    await safeSend(msg.channelId, `❌ Not restarting: ${dryRun}\nThe running daemon is left as it is.`, { replyTo: msg.id })
    return
  }
  void gateway.react(msg.channelId, msg.id, '🔄').catch(() => {})

  // A run in progress is taken up again by the next daemon (app/protocol/resume.ts); `restart +force` interrupts its turn holder for the boot.
  const activeRuns = getActiveRuns().length
  const cancelNote = activeRuns > 0 ? ` (${activeRuns} run${activeRuns > 1 ? 's' : ''} in progress, taken up again after the restart)` : ''

  const hydraTs = join(import.meta.dir, '..', '..', 'cli', 'hydra.ts')
  const fast = /\+fast\b/.test(msg.content)
  const fastFlag = `${fast ? ' --fast' : ''}${force ? ' --force' : ''}`
  const modeNote = fast ? '' : ' (validating)'
  await safeSend(msg.channelId, `🔄 Restarting daemon${cancelNote}${modeNote} — back in a moment...`, { replyTo: msg.id })

  try {
    const restartChatId = registry.resolveThreadId(msg)
    writeFileSync(RESTART_PENDING_FILE, JSON.stringify({ chatId: restartChatId, messageId: msg.id, ts: nowMs() }) + '\n')
  } catch {}

  let restartFailed = false
  try {
    execSync(`nohup bun "${hydraTs}" restart ${PLATFORM}${fastFlag} > /dev/null 2>&1 &`, {
      stdio: 'pipe',
      timeout: 10_000,
      killSignal: 'SIGKILL',
      shell: '/bin/bash',
      env: { ...process.env, PATH: `${homedir()}/.asdf/shims:${homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` },
    })
  } catch (err) {
    restartFailed = true
    const errMsg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`daemon: restart failed: ${errMsg}\n`)
  }
  if (restartFailed) {
    try { unlinkSync(RESTART_PENDING_FILE) } catch {}
    await safeSend(msg.channelId, `❌ Restart failed — daemon is still running on old code.`, { replyTo: msg.id })
  }
}

export async function announceRestartComplete(): Promise<void> {
  try {
    const raw = readFileSync(RESTART_PENDING_FILE, 'utf8')
    const { chatId, messageId, ts } = JSON.parse(raw) as { chatId: string; messageId: string; ts: number }
    unlinkSync(RESTART_PENDING_FILE)
    const elapsedSec = Math.round((nowMs() - ts) / 1000)
    await safeSend(chatId, `✨ Back online — restart took ${elapsedSec}s.`, { replyTo: messageId })
  } catch {}
}

export async function handleReconnectIntercept(msg: InboundMessage): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🔌').catch(() => {})
  if (!gateway.forceReconnect) {
    await safeSend(msg.channelId, `Reconnect not supported on this platform.`, { replyTo: msg.id })
    return
  }
  const result = await gateway.forceReconnect()
  const emoji = result.ok ? '✅' : '❌'
  await safeSend(msg.channelId, `${emoji} ${result.message}`, { replyTo: msg.id })
}

export async function handleCommandsIntercept(msg: InboundMessage): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '📋').catch(() => {})
  const text = [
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
    '• 🙈 `unwatch <pr-url>` · 📡 `watches` — list watched PRs' + (decisionsEnabled() ? ' · 🧭 `decisions` — list decisions waiting on you' : ''),
    '',
    '**Daemon:**',
    '• 💚 `health` · 🧩 `protocols` · 🔌 `reconnect` · 🔄 `restart`',
    '• 📋 `help` / `commands` — this list; by goal: docs/commands.md',
  ].join('\n')
  await safeSend(msg.channelId, text, { replyTo: msg.id })
}
