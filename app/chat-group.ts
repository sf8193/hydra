// The group a chat sits in: by what is stored and known of it, and, for a new chat nothing places, by a model's guess.

import { gateway } from '../infra/config.js'
import { classifySessionGroup } from '../engines/group-classify.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { actsFor } from '../sessions/specialists.js'
import { getConversationTable } from '../connectors/slack/runtime.js'
import { currentId } from '../routing/route.js'
import { resolveRootGroup } from '../shared/session-group.js'
import { appOfEntry, namesConversation, parseConversation } from '../shared/slack-conversation.js'
import { slackConfigured, type HydraConfig } from '../config/types.js'
import type { EngineName } from '../shared/engines/index.js'

export type Bound = readonly { app?: string; specialist?: string }[]

/** The Slack app of the conversation a session was born in. A stored id that no longer reads names none. */
function appOfConversation(id: string | undefined): string | undefined {
  if (id === undefined || !namesConversation(id)) return undefined
  try { return appOfEntry(parseConversation(id)) } catch { return undefined }
}

/** The Slack apps a chat is bound to: its own conversation's, its specialist's, and those of the conversations bound to either. */
function boundApps(info: SessionInfo | undefined, thread: string | undefined, specialist: string | undefined, cfg: HydraConfig, table: Bound): string[] {
  const declared = specialist === undefined ? undefined : cfg.specialists[specialist]
  const mine = table.filter(e => e.specialist !== undefined && (e.specialist === thread || currentId(cfg, e.specialist) === specialist))
  return [...new Set([appOfConversation(info?.conversation?.id), ...(declared?.pinnedTo ?? []), declared?.speaksAs, ...mine.map(appOfEntry)].filter((a): a is string => !!a))]
}

/** The conversation table's bindings, read only where Slack is configured. */
export const boundTable = (cfg: HydraConfig, slackTable: () => Bound = () => getConversationTable().list()): Bound =>
  slackConfigured(cfg) ? slackTable() : []

/** The group a session's chat is in, or undefined for none. */
export function sessionGroup(sessionId: string, cfg: HydraConfig, table: Bound): string | undefined {
  const info = registry.get(sessionId)
  const thread = info && (routeThreadId(info) ?? info.threadId)
  const meta = thread ? threadRegistry.get(thread) : undefined
  const specialist = actsFor(info, cfg)
  return resolveRootGroup({
    manualGroup: meta?.group,
    inferredGroup: meta?.inferredGroup,
    specialist,
    slackApps: boundApps(info, thread, specialist, cfg, table),
    paths: [info?.worktree?.repo, ...(info?.adoptedWorktrees ?? []).map(w => w.repo), info?.sessionMetadata?.cwd],
  }, cfg.groups, cfg.slackApps)
}

/** Asks a model to place a new root chat that nothing else places, and stores the answer. */
export async function guessGroup(sessionId: string, threadId: string, engine: EngineName, topic: string): Promise<void> {
  if (!gateway.page) return   // only the web page draws groups
  const cfg = currentHydraConfig()
  // A stored move, to a group or to none (''), is final.
  if (!cfg.groups?.length || threadRegistry.get(threadId)?.group !== undefined || sessionGroup(sessionId, cfg, boundTable(cfg))) return
  const info = registry.get(sessionId)
  const group = await classifySessionGroup(engine, topic, cfg.groups, info?.worktree?.repo ?? info?.sessionMetadata?.cwd)
  if (!group) return
  // Read again: the operator may have moved the chat, a rule may now place it, or the group left hydra.toml, while the model ran.
  const meta = threadRegistry.get(threadId), now = currentHydraConfig()
  if (!meta || meta.group !== undefined || !now.groups?.some(g => g.id === group) || sessionGroup(sessionId, now, boundTable(now))) return
  meta.inferredGroup = group
  threadRegistry.persist()
  gateway.page?.redraw()
}
