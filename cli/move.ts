// `hydra move <name>`: bring a Claude session from another hydra daemon on this machine to this one. The source is only read
// until the target's `import` answers ok; only then is it stopped. Its waits are held still meanwhile,
// so it is woken once for each. The source daemon may be an older build, so every check uses its files and the commands it already has.

import { randomUUID } from 'crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { expandHome } from './init.js'
import { readEnvFileValue, resolveConfig, sendRequest, shq, SPAWNING_REQUEST_TIMEOUT_MS } from './helpers.js'
import { liveClaudeStatuses } from '../engines/claude-status.js'
import { OWES_REPLY_NEXT } from '../infra/home-status.js'
import { copyTranscript, findTranscript } from '../infra/move-transcript.js'
import { sessionScratchpads, worktreesIn } from '../infra/worktree-manager.js'
import { platformStateDir, SPECIALIST_THREADS } from '../shared/constants.js'
import { engineProfile } from '../shared/engines/index.js'
import { sanitizeStoredHolds } from '../shared/holds.js'
import { openItems, sanitizeStoredItems, type ThreadItem } from '../shared/items.js'
import { sanitizeStoredWaits, WAITS_PAUSE_MS, type Wait } from '../shared/waits.js'
import { formatDuration } from '../shared/duration.js'
import { NO_GROUP_ID, OTHER_GROUP_ID } from '../shared/session-group.js'
import { LOCAL_HOST } from '../shared/host-protocol.js'
import { isChatPlatform } from '../shared/gateways/index.js'
import { EX_ALREADY_THERE, type CLICommandMap, type CLIRequest, type CLIResponse } from '../shared/cli-protocol.js'
import type { SessionInfo, ThreadMetadata } from '../sessions/registry.js'

const USAGE = 'usage: hydra move <name> --from <discord|slack|web> | --from-state-dir <dir> [--from-claude-dir <dir>] [--group <id>|none] [--dry-run]'

export const moveDeps = { send: sendRequest, scratchpads: sessionScratchpads, copy: copyTranscript }

export type MoveOpts = { name: string; srcStateDir: string; dstStateDir: string; fromPlatform?: string; fromClaudeDir?: string; group?: string | null; dryRun: boolean; json: boolean }

/** A refusal or failure, in the words to print. */
class Stop extends Error {}
function stop(why: string): never { throw new Stop(why) }

export function parseMoveArgs(args: string[]): Omit<MoveOpts, 'dstStateDir' | 'json'> {
  const flags: Record<string, string> = {}
  let name: string | undefined, dryRun = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--dry-run') dryRun = true
    else if (['--from', '--from-state-dir', '--from-claude-dir', '--group'].includes(a)) {
      const value = args[++i]
      if (!value || value.startsWith('-')) stop(`${a} requires a value\n${USAGE}`)
      flags[a] = value
    } else if (a.startsWith('-') || name) stop(`unknown argument "${a}"\n${USAGE}`)
    else name = a
  }
  const { '--from': from, '--from-state-dir': dir, '--from-claude-dir': claudeDir, '--group': group } = flags
  if (!name || !(from || dir)) stop(USAGE)
  if (from && !isChatPlatform(from)) stop(`--from must be discord, slack or web, not "${from}"`)
  return {
    name, dryRun,
    srcStateDir: dir ? resolve(dir) : platformStateDir(from!),
    ...(from && { fromPlatform: from }),
    ...(claudeDir && { fromClaudeDir: resolve(claudeDir) }),
    ...(group && { group: group === NO_GROUP_ID || group === OTHER_GROUP_ID ? null : group }),
  }
}

/** A daemon's Claude config dir as its .env says. Never this process's CLAUDE_CONFIG_DIR, which belongs to whoever runs the command. */
export function envClaudeDir(stateDir: string): string {
  const set = readEnvFileValue(join(stateDir, '.env'), 'CLAUDE_CONFIG_DIR')
  return set ? expandHome(set) : join(homedir(), '.claude')
}

/** A daemon's state file, or `missing` when there is none. */
function readState<T>(path: string, missing: T): T {
  if (!existsSync(path)) return missing
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch (err) { return stop(`cannot read ${path}: ${(err as Error).message}`) }
}
const records = <T>(path: string): T[] => Object.values(readState<Record<string, T> | T[]>(path, []))

async function ask<K extends keyof CLICommandMap>(stateDir: string, command: K, params: CLICommandMap[K], timeoutMs?: number): Promise<CLIResponse & { unanswered?: true }> {
  const id = randomUUID()
  try {
    return await moveDeps.send(join(stateDir, 'daemon.sock'), { type: 'cli', command, id, params } as CLIRequest, timeoutMs)
  } catch (err) {
    return { type: 'cli-response', command, id, ok: false, error: (err as Error).message, unanswered: true }
  }
}

const waitsLine = (waits: readonly Wait[]): string[] => waits.length ? [`  waits: ${waits.length} pending (carried over)`] : []
const itemsLine = (open: readonly ThreadItem[]): string[] => open.length ? [`  items: ${open.length} open (carried over)`] : []

async function move(o: MoveOpts): Promise<void> {
  const { name, srcStateDir: src, dstStateDir: dst } = o
  for (const dir of [src, dst]) if (!existsSync(dir)) stop(`no state dir ${dir}`)
  const srcReal = realpathSync(src)
  if (srcReal === realpathSync(dst)) stop(`source and target are the same daemon (${src})`)

  // Preflight: everything up to the dry-run exit only reads.
  const named = records<SessionInfo>(join(src, 'sessions.json')).filter(s => s.tmuxName === name)
  const session = named.find(s => !s.deadAt) ?? named[0]
  if (!session) stop(`no session "${name}" in ${src}`)
  if (session.deadAt) stop('session is dead; revive it first')
  const cid = session.claudeSessionId
  if (!engineProfile(session.engine).recordsClaudeSessionId) stop(`only Claude sessions can be moved, and ${name} runs on ${session.engine}`)
  if (session.host && session.host !== LOCAL_HOST) stop(`${name} runs on host ${session.host}; only sessions on this machine can be moved`)
  if (session.sessionType === 'thread_guest') stop('a guest session cannot be moved')
  // specialists.json: where a source not yet migrated keeps them.
  const specialists = [SPECIALIST_THREADS, 'specialists.json'].flatMap(f => records<{ threadId?: string }>(join(src, f)))
  if (session.policy?.specialist || specialists.some(p => p.threadId === session.threadId)) stop('specialist sessions cannot be moved in v1')
  if (!cid) stop(`${name} has no Claude session id to resume`)

  const list = await ask(src, 'list', {})
  if (!list.ok) stop(`cannot ask the source daemon what ${name} is doing: ${list.error}`)
  const row = (list.data as { sessionId?: string; status?: string; next?: string }[]).find(r => r.sessionId === session.sessionId)
  if (!row || (row.status !== 'idle' && row.status !== 'needs_you') || row.next === OWES_REPLY_NEXT) {
    stop(`${name} is busy or not connected (status ${row?.status ?? 'unknown'}${row?.next ? `, next: ${row.next}` : ''}); wait until it is idle`)
  }
  const srcClaude = o.fromClaudeDir ?? envClaudeDir(src)
  // Any of them: with two under one name there is no telling which is the session.
  const statuses = liveClaudeStatuses(name, join(srcClaude, 'sessions'))
  const live = statuses.find(s => s.status !== 'idle')
  if (live) stop(`Claude is currently ${live.status} (wait for idle or background shell to finish)`)
  if (statuses.length > 1) stop(`${statuses.length} Claudes run under ${name}, so there is no telling which to move: close the extra one`)
  // After /clear the record names the old conversation until the session reconnects: moving it would stop the new one.
  if (statuses[0] && statuses[0].sessionId !== cid) stop(`${name} is in another conversation than the one hydra recorded (after /clear?): relaunch it, then move`)
  const transcript = findTranscript(srcClaude, cid)
  if (!transcript) stop(`no transcript for Claude session ${cid} under ${srcClaude}; pass --from-claude-dir`)

  // An older source's kill also cleans the scratchpads of the thread's handoff predecessors.
  const thread = records<ThreadMetadata>(join(src, 'threads.json')).find(t => t.threadId === session.threadId)
  const scratchIds = new Set([cid, ...(thread?.sessionHistory ?? []).flatMap(h => h.claudeSessionId ?? [])])
  const treesOf = (ids: string[]) => ids.flatMap(id => moveDeps.scratchpads(id)).flatMap(worktreesIn)
  // The target's record names only the moved conversation, so it never cleans an earlier one's scratchpad.
  const orphaned = treesOf([...scratchIds].filter(id => id !== cid))
  const recorded = [...(session.worktree ? [session.worktree.path] : []), ...(session.adoptedWorktrees ?? []).map(w => w.path)]
  const worktrees = [...recorded, ...treesOf([cid]), ...orphaned]
  const srcHealth = await ask(src, 'health', {})
  if (!srcHealth.ok) stop(`cannot check the source daemon's health: ${srcHealth.error}`)
  const { keepWorktree: canKeep = false, movesWaits: srcMovesWaits = false } = (srcHealth.data ?? {}) as { keepWorktree?: boolean; movesWaits?: boolean }
  if (worktrees.length && !canKeep) stop(`source daemon does not support --keep-worktree yet; refusing to risk deleting worktree(s): ${worktrees.join(', ')}`)
  const dstHealth = await ask(dst, 'health', {})
  if (!dstHealth.ok) stop(`target daemon is not reachable: ${dstHealth.error}`)
  const { claudeConfigDir: dstClaude, groups: dstGroups = [], movesWaits: dstMovesWaits = false, movesItems = false } = (dstHealth.data ?? {}) as { claudeConfigDir?: string; groups?: string[]; movesWaits?: boolean; movesItems?: boolean }
  if (!dstClaude) stop('the target daemon is too old to import a session; update and restart it')
  if (o.group && !dstGroups.includes(o.group)) stop(`the target has no group ${o.group}`)

  const { waits: pending = [], dropped: droppedWaits } = sanitizeStoredWaits(thread?.waits)
  const waitsMove = srcMovesWaits && dstMovesWaits
  if (pending.length && !waitsMove) {
    stop(`${name} would lose its ${pending.length} ${pending.length === 1 ? 'wait' : 'waits'} (${pending.map(w => w.why).join('; ')}): the ${srcMovesWaits ? 'target' : 'source'} daemon is too old to move them. `
      + 'Update and restart it, or cancel them first (`waits` in its thread lists them)')
  }

  const prWatches = records<{ prUrl: string; threadId?: string; sessionId?: string }>(join(src, 'pr-watches.json'))
    .filter(w => w.threadId === session.threadId || w.sessionId === session.sessionId).map(w => w.prUrl)
  const { holds = [], dropped: droppedHolds } = sanitizeStoredHolds(thread?.holds)
  const { items = [], dropped: droppedItems } = sanitizeStoredItems(thread?.items), openNow = openItems(items)
  if (openNow.length && !movesItems) stop(`${name} would lose its ${openNow.length} open ${openNow.length === 1 ? 'item' : 'items'} (${openNow.map(i => i.key).join('; ')}): the target daemon is too old to take them. Update and restart it, or close them first`)
  const warnings = [
    ...prWatches.map(url => `warning: PR watch is not moved, add it again on the target: ${url}`),
    ...droppedHolds.map(bad => `warning: malformed hold on source thread was not moved (${bad})`),
    ...droppedWaits.map(bad => `warning: malformed wait on source thread was not moved (${bad})`),
    ...droppedItems.map(bad => `warning: malformed item on source thread was not moved (${bad})`),
    ...orphaned.map(path => `warning: a worktree from before a handoff stays on disk, and the target will not remove it: ${path}`),
  ]

  const topic = thread?.topic ?? session.topic
  const description = thread?.description ?? session.description
  const model = session.sessionMetadata?.model
  const cwd = session.launchCwd ?? session.sessionMetadata?.cwd
  const gone = [cwd, ...recorded].find(p => p !== undefined && !existsSync(p))
  if (!cwd || gone) stop(gone ? `${gone} does not exist` : `${name} has no recorded working directory`)

  if (o.dryRun) {
    const plan = {
      session: name, model, cwd, transcript: transcript.jsonlPath, bytes: statSync(transcript.jsonlPath).size,
      siblingFiles: transcript.siblingDir ? readdirSync(transcript.siblingDir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).length : 0,
      from: src, to: dst, group: o.group === undefined ? 'auto' : o.group ?? NO_GROUP_ID, worktrees, holds, waits: pending, items: openNow, prWatches, warnings,
    }
    console.log(o.json ? JSON.stringify(plan) : [
      `dry run: would move ${name} (${model ?? 'default model'}, ${cwd})`,
      `  from ${src}`, `  to   ${dst} (group: ${plan.group})`,
      `  transcript: ${plan.bytes} bytes + ${plan.siblingFiles} files`,
      `  worktrees: ${worktrees.length ? `${worktrees.join(', ')} (kept)` : 'none'}`,
      ...(holds.length ? [`  holds: ${holds.length} active (carried over)`] : []),
      ...waitsLine(pending),
      ...itemsLine(openNow),
      ...warnings,
    ].join('\n'))
    return
  }

  // Already running there (a retry after a failed stop): that copy is live, and must not be written over.
  const running = records<SessionInfo>(join(dst, 'sessions.json')).some(s => s.claudeSessionId === cid && !s.deadAt)
  const sizeAtCopy = statSync(transcript.jsonlPath).size
  // From here the source delivers none of its waits, so one that falls due meanwhile is delivered once, by whoever has the session at the end.
  const paused = waitsMove ? await ask(src, 'waits-pause', { name: session.tmuxName, paused: true }) : undefined
  if (paused && !paused.ok) stop(`cannot move the waits of ${name}: ${paused.error}`)
  const waits = (paused?.data as { waits: Wait[] } | undefined)?.waits ?? []
  const letGo = async () => { if (paused) await ask(src, 'waits-pause', { name: session.tmuxName, paused: false }) }
  let copied: ReturnType<typeof copyTranscript> | undefined
  try { copied = running ? undefined : moveDeps.copy(srcClaude, dstClaude, cid) } catch (err) { await letGo(); throw err }
  const imp = await ask(dst, 'import', {
    idempotencyKey: `import:${srcReal}:${session.sessionId}`,
    claudeSessionId: cid, cwd, name: session.tmuxName, description, topic, model,
    ...(o.group !== undefined && { group: o.group }),
    ...(o.fromPlatform && { fromPlatform: o.fromPlatform }),
    ...(session.threadId && { formerThreadIds: [session.threadId, ...(thread?.formerThreadIds ?? [])] }),
    ...(holds.length && { holds }),
    ...(waits.length && { waits }),
    ...(movesItems && items.length && { items }),
    ...(session.worktree && { worktree: session.worktree }),
    ...(session.adoptedWorktrees?.length && { adoptedWorktrees: session.adoptedWorktrees }),
  }, SPAWNING_REQUEST_TIMEOUT_MS)
  if (!imp.ok) {
    // The target has the session, and its waits, or may have: the source must not wake for them yet.
    const mayBeThere = imp.unanswered || imp.exitCode === EX_ALREADY_THERE
    if (!mayBeThere) await letGo()
    const still = mayBeThere && waits.length ? `\nIts waits stay paused on the source for up to ${formatDuration(WAITS_PAUSE_MS)}, then go on there.` : ''
    stop(`import failed or did not answer: ${imp.error}\n${name} was left running on the source; re-running the same command is safe.${still}`)
  }
  const to = imp.data as { name: string; threadId: string; url?: string; renamedFrom?: string; alreadyImported?: boolean }
  // An import that worked on an earlier try took the waits and items of that time.
  const took = to.alreadyImported ? records<ThreadMetadata>(join(dst, 'threads.json')).find(t => t.threadId === to.threadId) : { waits, items }
  const there = took?.waits ?? [], openThere = openItems(took?.items)
  const notThere = waits.filter(w => !there.some(t => t.id === w.id))

  const kill = await ask(src, 'kill', { name: session.tmuxName, ...(canKeep && { keepWorktree: true }) }, SPAWNING_REQUEST_TIMEOUT_MS)
  if (!kill.ok) {
    stop(`${name} IS now live on the target as ${to.name} (thread ${to.threadId}), but stopping the source failed: ${kill.error}\n`
      + `Two copies must not run at once: re-run the same move command, or \`hydra --state-dir ${shq(src)} kill ${shq(name)}\`.`)
  }

  // The source took messages until it was stopped, and an older daemon has no way to hold them.
  // With one Claude dir for both daemons it is one file, and the target's own session is writing it now.
  const oneFile = existsSync(dstClaude) && realpathSync(srcClaude) === realpathSync(dstClaude)
  const late = !oneFile && statSync(transcript.jsonlPath).size !== sizeAtCopy
    ? [`warning: ${name} wrote to its conversation during the move; the moved copy may lack that. See ${transcript.jsonlPath}`] : []
  const waitsLeft = notThere.map(w => `warning: a wait is not on the target; it was delivered there after the first try, or set since: ${w.why} (due ${new Date(w.at).toISOString()})`)
  const back = `hydra --state-dir ${shq(src)} move ${shq(to.name)} --from-state-dir ${shq(dst)} --from-claude-dir ${shq(dstClaude)}`
  console.log(o.json ? JSON.stringify({ ...to, transcript: copied, keptWorktree: canKeep, waits: there, items: openThere, prWatches, warnings: [...late, ...waitsLeft, ...warnings], moveBack: back }) : [
    `moved ${name} to ${to.name}${to.renamedFrom ? ` (renamed from ${to.renamedFrom})` : ''}, thread ${to.threadId}${to.url ? ` ${to.url}` : ''}`,
    `  transcript: ${copied ? `${copied.bytes} bytes + ${copied.siblingFiles} files` : 'already there'}`,
    `  source stopped${worktrees.length ? `; kept ${worktrees.join(', ')}` : ''}`,
    ...waitsLine(there),
    ...itemsLine(openThere),
    ...late,
    ...waitsLeft,
    ...warnings,
    `  to move back: ${back}`,
  ].join('\n'))
}

export async function runMove(o: MoveOpts): Promise<number> {
  try { await move(o); return 0 } catch (err) {
    console.error(`error: ${(err as Error).message}`)
    return 1
  }
}

export async function moveCommand(args: string[], daemonName: string | undefined, stateDir: string | undefined, json: boolean): Promise<number> {
  let parsed: ReturnType<typeof parseMoveArgs>
  try { parsed = parseMoveArgs(args) } catch (err) {
    console.error(`error: ${(err as Error).message}`)
    return 1
  }
  return runMove({ ...parsed, dstStateDir: resolveConfig(daemonName, stateDir).stateDir, json })
}
