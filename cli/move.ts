// `hydra move <name>`: bring a Claude session from another hydra daemon on this machine to this one. The source is only read
// until the target's `import` answers ok; only then is it stopped. The source daemon may be an older build, so every check
// uses its files and the commands it already has.

import { randomUUID } from 'crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { readEnvFileValue, resolveConfig, sendRequest, SPAWNING_REQUEST_TIMEOUT_MS } from './helpers.js'
import { readClaudeStatus } from '../engines/claude-status.js'
import { copyTranscript, findTranscript } from '../infra/move-transcript.js'
import { sessionScratchpads, worktreesIn } from '../infra/worktree-manager.js'
import { platformStateDir, SPECIALIST_THREADS } from '../shared/constants.js'
import { isChatPlatform } from '../shared/gateways/index.js'
import type { CLICommandMap, CLIRequest, CLIResponse } from '../shared/cli-protocol.js'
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
    ...(group && { group: group === 'none' || group === 'other' ? null : group }),
  }
}

/** A daemon's Claude config dir as its .env says. Never this process's CLAUDE_CONFIG_DIR, which belongs to whoever runs the command. */
export function envClaudeDir(stateDir: string): string {
  const set = readEnvFileValue(join(stateDir, '.env'), 'CLAUDE_CONFIG_DIR')
  return set ? set.replace(/^~(?=\/|$)/, homedir()) : join(homedir(), '.claude')
}

/** A daemon's state file, or `missing` when there is none. */
function readState<T>(path: string, missing: T): T {
  if (!existsSync(path)) return missing
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch (err) { return stop(`cannot read ${path}: ${(err as Error).message}`) }
}
const records = <T>(path: string): T[] => Object.values(readState<Record<string, T> | T[]>(path, []))

async function ask<K extends keyof CLICommandMap>(stateDir: string, command: K, params: CLICommandMap[K], timeoutMs?: number): Promise<CLIResponse> {
  const id = randomUUID()
  try {
    return await moveDeps.send(join(stateDir, 'daemon.sock'), { type: 'cli', command, id, params } as CLIRequest, timeoutMs)
  } catch (err) {
    return { type: 'cli-response', command, id, ok: false, error: (err as Error).message }
  }
}

async function move(o: MoveOpts): Promise<void> {
  const { name, srcStateDir: src, dstStateDir: dst } = o
  for (const dir of [src, dst]) if (!existsSync(dir)) stop(`no state dir ${dir}`)
  if (realpathSync(src) === realpathSync(dst)) stop(`source and target are the same daemon (${src})`)

  // Preflight: everything up to the dry-run exit only reads.
  const named = records<SessionInfo>(join(src, 'sessions.json')).filter(s => s.tmuxName === name)
  const session = named.find(s => !s.deadAt) ?? named[0]
  if (!session) stop(`no session "${name}" in ${src}`)
  if (session.deadAt) stop('session is dead; revive it first')
  const cid = session.claudeSessionId
  if (session.engine && session.engine !== 'claude') stop(`only Claude sessions can be moved, and ${name} runs on ${session.engine}`)
  if (session.sessionType === 'thread_guest') stop('a guest session cannot be moved')
  const specialists = records<{ threadId?: string }>(join(src, SPECIALIST_THREADS))
  if (session.policy?.specialist || specialists.some(p => p.threadId === session.threadId)) stop('specialist sessions cannot be moved in v1')
  if (!cid) stop(`${name} has no Claude session id to resume`)

  const list = await ask(src, 'list', {})
  if (!list.ok) stop(`cannot ask the source daemon what ${name} is doing: ${list.error}`)
  const row = (list.data as { sessionId?: string; status?: string; holder?: unknown; next?: string }[]).find(r => r.sessionId === session.sessionId)
  if (!row || (row.status !== 'idle' && row.status !== 'needs_you') || row.holder === 'me' || row.next === 'answer the operator') {
    stop(`${name} is busy or not connected (status ${row?.status ?? 'unknown'}${row?.next ? `, next: ${row.next}` : ''}); wait until it is idle`)
  }
  const srcClaude = o.fromClaudeDir ?? envClaudeDir(src)
  const live = readClaudeStatus(name, join(srcClaude, 'sessions'))
  if (live && live.status !== 'idle') stop(`Claude is currently ${live.status} (wait for idle or background shell to finish)`)
  const transcript = findTranscript(srcClaude, cid)
  if (!transcript) stop(`no transcript for Claude session ${cid} under ${srcClaude}; pass --from-claude-dir`)

  const scratchTrees = moveDeps.scratchpads(cid).flatMap(worktreesIn)
  const worktrees = [...(session.worktree ? [session.worktree.path] : []), ...(session.adoptedWorktrees ?? []).map(w => w.path), ...scratchTrees]
  const srcHealth = await ask(src, 'health', {})
  const canKeep = srcHealth.ok && !!(srcHealth.data as { keepWorktree?: boolean } | undefined)?.keepWorktree
  if (worktrees.length && !canKeep) stop(`source daemon does not support --keep-worktree yet; refusing to risk deleting worktree(s): ${worktrees.join(', ')}`)
  const dstHealth = await ask(dst, 'health', {})
  if (!dstHealth.ok) stop(`target daemon is not reachable: ${dstHealth.error}`)
  const dstClaude = (dstHealth.data as { claudeConfigDir?: string } | undefined)?.claudeConfigDir ?? envClaudeDir(dst)

  const prWatches = records<{ prUrl: string; threadId?: string; sessionId?: string }>(join(src, 'pr-watches.json'))
    .filter(w => w.threadId === session.threadId || w.sessionId === session.sessionId).map(w => w.prUrl)
  const warnWatches = prWatches.map(url => `warning: PR watch is not moved, add it again on the target: ${url}`)

  const thread = records<ThreadMetadata>(join(src, 'threads.json')).find(t => t.threadId === session.threadId)
  const topic = thread?.topic ?? session.topic
  const description = thread?.description ?? session.description
  const model = session.sessionMetadata?.model
  const cwd = session.launchCwd ?? session.sessionMetadata?.cwd

  if (o.dryRun) {
    const plan = {
      session: name, model, cwd, transcript: transcript.jsonlPath, bytes: statSync(transcript.jsonlPath).size,
      siblingFiles: transcript.siblingDir ? readdirSync(transcript.siblingDir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).length : 0,
      from: src, to: dst, group: o.group === undefined ? 'auto' : o.group ?? 'none', worktrees, prWatches,
    }
    console.log(o.json ? JSON.stringify(plan) : [
      `dry run: would move ${name} (${model ?? 'default model'}, ${cwd})`,
      `  from ${src}`, `  to   ${dst} (group: ${plan.group})`,
      `  transcript: ${plan.bytes} bytes + ${plan.siblingFiles} files`,
      `  worktrees: ${worktrees.length ? `${worktrees.join(', ')} (kept)` : 'none'}`,
      ...warnWatches,
    ].join('\n'))
    return
  }

  const copied = moveDeps.copy(srcClaude, dstClaude, cid)
  const imp = await ask(dst, 'import', {
    idempotencyKey: `import:${realpathSync(src)}:${session.sessionId}`,
    claudeSessionId: cid, cwd, name: session.tmuxName, description, topic, model,
    ...(o.group !== undefined && { group: o.group }),
    ...(o.fromPlatform && { fromPlatform: o.fromPlatform }),
    ...(session.threadId && { fromThreadId: session.threadId }),
    ...(session.worktree && { worktree: session.worktree }),
    ...(session.adoptedWorktrees?.length && { adoptedWorktrees: session.adoptedWorktrees }),
  }, SPAWNING_REQUEST_TIMEOUT_MS)
  if (!imp.ok) stop(`import failed, ${name} was left running on the source: ${imp.error}`)
  const to = imp.data as { name: string; threadId: string; url?: string; renamedFrom?: string }

  const kill = await ask(src, 'kill', { name: session.tmuxName, ...(canKeep && { keepWorktree: true }) }, SPAWNING_REQUEST_TIMEOUT_MS)
  if (!kill.ok) {
    stop(`${name} IS now live on the target as ${to.name} (thread ${to.threadId}), but stopping the source failed: ${kill.error}\n`
      + `Two copies must not run at once: re-run the same move command, or \`hydra --state-dir ${src} kill ${name}\`.`)
  }

  const back = `hydra --state-dir ${src} move ${to.name} --from-state-dir ${dst} --from-claude-dir ${dstClaude}`
  console.log(o.json ? JSON.stringify({ ...to, transcript: copied, keptWorktree: canKeep, prWatches, moveBack: back }) : [
    `moved ${name} to ${to.name}${to.renamedFrom ? ` (renamed from ${to.renamedFrom})` : ''}, thread ${to.threadId}${to.url ? ` ${to.url}` : ''}`,
    `  transcript: ${copied.bytes} bytes + ${copied.siblingFiles} files`,
    `  source stopped${worktrees.length ? `; kept ${worktrees.join(', ')}` : ''}`,
    ...warnWatches,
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
