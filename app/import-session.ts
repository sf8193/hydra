// `hydra move`, what each daemon does for it. The source holds a session's waits still (`waits-pause`). The target resumes a Claude
// conversation brought from another daemon in a new chat thread here (`import`): the CLI has already copied the transcript, and stops
// the source only once this answers ok, so every failure must leave no live session behind.

import { existsSync } from 'fs'
import { LOCAL_HOST } from '../shared/host-protocol.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { cliCaller } from '../sessions/cli-caller.js'
import { occupancy } from '../sessions/session-reachability.js'
import { isSpecialistName } from '../sessions/specialists.js'
import { gateway } from '../infra/config.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { checkIdempotency, registerIdempotency, updateIdempotency } from '../infra/idempotency.js'
import { transcriptPathFor } from '../infra/usage.js'
import { modelRefusal, resolveSpawnTarget } from '../shared/constants.js'
import { engineProfile } from '../shared/engines/index.js'
import { MAX_HOLDS_PER_THREAD, sanitizeStoredHolds } from '../shared/holds.js'
import { formatItemsNotice, MAX_OPEN_ITEMS, openItems, sanitizeStoredItems } from '../shared/items.js'
import { isGroup } from '../shared/session-group.js'
import { renderedNameProblem } from '../shared/session-name.js'
import { buildMovedNotice } from '../shared/prompts/session.js'
import { forNewThread, MAX_WAITS_PER_THREAD, sanitizeStoredWaits, withWaitsNotice } from '../shared/waits.js'
import { adoptItems } from '../sessions/items.js'
import { storeWaits } from '../sessions/waits.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { EX_ALREADY_THERE, type CLIRequestFor, type CLIResponse } from '../shared/cli-protocol.js'
import { doSpawnSession, killSession } from './session-lifecycle.js'
import { HEALTH_TIMEOUT_MS, waitForBridge } from './lifecycle/revive.js'
import { guessGroup } from './chat-group.js'
import { setChatGroup } from './web-sessions.js'
import { sessionByName } from './targets.js'
import { pauseWaits, resumeWaits } from './waits.js'

export const importDeps = { doSpawnSession, killSession, waitForBridge, setChatGroup, guessGroup }

export async function handleWaitsPause(req: CLIRequestFor<'waits-pause'>): Promise<CLIResponse> {
  const answer = (r: { data: unknown } | { error: string }): CLIResponse => ({ type: 'cli-response', command: req.command, id: req.id, ok: 'data' in r, ...r })
  if (cliCaller(req).kind !== 'operator') return answer({ error: 'waits-pause is run from the operator\'s shell only. Nothing was changed.' })
  const info = sessionByName(req.params.name ?? '')
  if (!info) return answer({ error: `session "${req.params.name}" not found` })
  if (!req.params.paused) { resumeWaits(info); return answer({ data: {} }) }
  const r = await pauseWaits(info)
  return answer('refused' in r ? { error: r.refused } : { data: r })
}

export async function handleImport(req: CLIRequestFor<'import'>, deps = importDeps): Promise<CLIResponse> {
  const base = { type: 'cli-response' as const, command: req.command, id: req.id }
  const ok = (data: unknown): CLIResponse => ({ ...base, ok: true, data })
  const fail = (error: string, extra?: { data?: unknown; exitCode?: number }): CLIResponse => ({ ...base, ok: false, error, ...extra })

  const { idempotencyKey, claudeSessionId, cwd, name, description, topic, model, group, fromPlatform, worktree, adoptedWorktrees } = req.params
  const formerThreadIds = [...new Set((req.params.formerThreadIds ?? []).map(id => id.trim()).filter(Boolean))]
  const checkedHolds = sanitizeStoredHolds(req.params.holds)
  const { waits = [], dropped: badWaits } = sanitizeStoredWaits(req.params.waits)
  const { items = [], dropped: badItems } = sanitizeStoredItems(req.params.items)

  if (cliCaller(req).kind !== 'operator') return fail('import is run from the operator\'s shell only. Nothing was imported.')
  if (!idempotencyKey) return fail('idempotency-key is required')
  if (!claudeSessionId) return fail('claudeSessionId is required')
  if (!transcriptPathFor(claudeSessionId)) return fail(`no transcript for Claude session ${claudeSessionId} in this daemon's config dir: copy it first`)
  if (!cwd || !existsSync(cwd)) return fail(`working directory ${cwd || '(none)'} does not exist`)
  const refused = model ? modelRefusal(model) : undefined
  if (refused) return fail(refused)
  // Only a Claude conversation can be resumed, so a move that names no model runs on Claude whatever the spawn default is.
  const engine = model ? resolveSpawnTarget(model, undefined).engine : 'claude'
  if (!engineProfile(engine).recordsClaudeSessionId) return fail(`model "${model}" runs on ${engineProfile(engine).label}, which cannot resume a Claude conversation`)
  const cfg = currentHydraConfig()
  if (typeof group === 'string' && !isGroup(group, cfg.groups, cfg.slackApps)) return fail(`no group ${group}`)
  const gone = [worktree, ...(adoptedWorktrees ?? [])].find(w => w && !existsSync(w.path))
  if (gone) return fail(`worktree ${gone.path} does not exist`)
  if (checkedHolds.dropped.length) return fail(`invalid holds: ${checkedHolds.dropped.join('; ')}`)
  if (checkedHolds.holds && checkedHolds.holds.length > MAX_HOLDS_PER_THREAD) return fail(`too many holds (max ${MAX_HOLDS_PER_THREAD})`)
  if (badWaits.length) return fail(`invalid waits: ${badWaits.join('; ')}`)
  if (badItems.length) return fail(`invalid items: ${badItems.join('; ')}`)
  if (openItems(items).length > MAX_OPEN_ITEMS) return fail(`too many open items (max ${MAX_OPEN_ITEMS})`)
  if (waits.length > MAX_WAITS_PER_THREAD) return fail(`too many waits (max ${MAX_WAITS_PER_THREAD})`)

  const check = checkIdempotency(idempotencyKey)
  if (check.blocked) {
    // A retried move whose import already worked goes on to stop its source.
    const existing = registry.get(check.entry.sessionId)
    if (existing && existing.claudeSessionId === claudeSessionId && occupancy(existing) !== 'dead') {
      return ok({ sessionId: existing.sessionId, name: existing.tmuxName, threadId: existing.threadId, url: existing.threadUrl, alreadyImported: true })
    }
    return fail(`idempotency key "${idempotencyKey}" already exists (status: ${check.entry.status}, session: ${check.entry.sessionId})`, { data: { existing: check.entry }, exitCode: EX_ALREADY_THERE })
  }
  // A daemon restart while an import waits for its bridge fails the key and keeps the session.
  const running = [...registry.values()].find(s => s.claudeSessionId === claudeSessionId && occupancy(s) !== 'dead')
  if (running) return fail(`that conversation already runs here as ${running.tmuxName}. Nothing was imported.`, { exitCode: EX_ALREADY_THERE })
  registerIdempotency(idempotencyKey, '', undefined, 'pending')

  const title = topic || description || 'Imported session'
  // A name a specialist owns, or one that cannot name a session, is left behind and a free one picked.
  const reuseName = name && !isSpecialistName(name) && !renderedNameProblem(name) ? name : undefined
  let result
  try {
    result = await deps.doSpawnSession(title, undefined, undefined, {
      initiator: 'operator', trigger: 'CLI', resumeFrom: claudeSessionId, launchCwd: cwd, engine, host: LOCAL_HOST,
      ...(reuseName && { reuseName }), ...(model && { model }), ...(worktree && { reuseWorktree: worktree }),
      carryOver: {
        ...(description && { description }),
        ...(adoptedWorktrees?.length && { adoptedWorktrees }),
      },
    })
  } catch (err) {
    updateIdempotency(idempotencyKey, { status: 'failed' })
    return fail(err instanceof Error ? err.message : String(err))
  }
  const { sessionId, threadId } = result

  try {
    if (!(await deps.waitForBridge(sessionId, HEALTH_TIMEOUT_MS))) throw new Error(`imported session did not connect within ${HEALTH_TIMEOUT_MS / 1000}s`)

    const meta = threadRegistry.get(threadId)!
    if (description) meta.description = description
    if (topic) meta.topic = topic
    if (formerThreadIds.length) meta.formerThreadIds = formerThreadIds
    if (checkedHolds.holds?.length) meta.holds = checkedHolds.holds
    threadRegistry.persist()
    // hydra.toml may have dropped the group while the session started.
    const why = group === undefined ? undefined : deps.setChatGroup(threadId, group)
    if (why) throw new Error(why.error)
    // Claude's --resume takes no prompt: it is told once the import has held.
    transport.sendOrQueue(sessionId, {
      type: 'notification',
      content: [withWaitsNotice(buildMovedNotice({ sessionId, threadId, fromPlatform, fromThreadId: formerThreadIds[0] }), waits, nowMs()), formatItemsNotice(items, nowMs())].filter(Boolean).join('\n\n'),
      meta: { chat_id: threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
    })
    // The spawn guesses no group for a resume, and this chat is new here.
    if (group === undefined) void deps.guessGroup(sessionId, threadId, engine, title)
      .catch(err => process.stderr.write(`daemon: group guess for imported ${result.name} failed: ${err instanceof Error ? err.message : err}\n`))
    // Last: an import that is rolled back must never have woken anyone.
    if (waits.length) storeWaits(threadId, forNewThread(waits))
    adoptItems(threadId, items)
    gateway.page?.redraw()
    updateIdempotency(idempotencyKey, { status: 'spawned', sessionId })
  } catch (err) {
    const info = registry.get(sessionId)
    // A kill that fails must not leave the key pending (the move is retried under it), nor hide why the import failed.
    let kept: string | undefined
    try { if (info) await deps.killSession(info, 'import failed', { ended: 'killed by hydra', skipWorktreeDestroy: true }) }
    catch (killErr) { kept = `${result.name} could not be stopped here (${killErr instanceof Error ? killErr.message : killErr}): kill it before retrying` }
    updateIdempotency(idempotencyKey, { status: 'failed' })
    return fail(`${err instanceof Error ? err.message : err}; ${kept ?? 'rolled back'} and left source untouched`)
  }

  return ok({ sessionId, name: result.name, threadId, url: result.url, ...(name && result.name !== name && { renamedFrom: name }) })
}
