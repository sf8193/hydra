// `hydra health`'s Slack lines.
import { AUTO_ENABLE_EVENTS, type TokenHealth } from '../connectors/slack/config-token.js'
import { UNSURE_COUNT } from '../shared/constants.js'

/** The token hydra turns live events back on with, once the operator has made one. */
const tokenLine = (t: TokenHealth | null | undefined): string[] => !t ? []
  : [t.refused ? `  live events: hydra can't turn them back on, its token no longer works · fix: hydra slack ${AUTO_ENABLE_EVENTS}` : `  live events: hydra turns them back on if Slack switches them off · token last renewed ${new Date(t.renewedAt).toISOString().slice(0, 10)}`]

type AppHealthView = { name?: string; state: string; downMin: number | null; lastActivityAgeMin: number | null; catchUp: { ok: boolean; ageMin: number; reason?: string } | null; missingScopes?: { option: string; any: string[] }[] | null; tokens?: { ok: boolean; why?: string }; probeError?: string; eventsOff?: boolean; eventsSwitchedOn?: boolean; connectionCount?: { count: number; ageMin: number; sure: boolean } | null }
export type SlackHealthView = { listener?: AppHealthView; apps?: Record<string, AppHealthView>; conversations: number; readAsOperator: number; owed: number; oldestOwedAgeMin: number | null; owedLate?: { conversation: string; to?: string; count: number; oldestAgeMin: number; cause: string }[]; owedLateAfterMin?: number; configToken?: TokenHealth | null }

/**
 * `hydra health`'s Slack lines: one for the whole, as it always was, when the only app is `default`; with several (or one that
 * is not `default`), a header and a line for each app, with its name: connection, last event, catch-up and scope status.
 */
export function slackHealthLines(s: SlackHealthView): string[] {
  const catchUpOf = (l: AppHealthView | undefined) => l?.catchUp ? ` · catch-up ${l.catchUp.ok ? 'ok' : `failing (${l.catchUp.reason ?? 'see log'})`} ${l.catchUp.ageMin} min ago` : ''
  const stateOf = (l: AppHealthView | undefined) => !l ? 'off' : l.state === 'up' ? 'up' : `${l.state}${l.downMin !== null ? ` ${l.downMin} min` : ''}`
  // Said beside the catch-up it explains: messages still arrive, only through catch-up.
  const eventsOffOf = (l: AppHealthView | undefined) => l?.eventsSwitchedOn ? ' · live events switched back on by hydra, waiting for one to arrive' : l?.eventsOff ? ' · live events probably off: turn Enable Events back on' : ''
  const countOf = (l: AppHealthView | undefined) => l?.connectionCount ? ` · Slack counts ${l.connectionCount.count} connection${l.connectionCount.count === 1 ? '' : 's'}, ${l.connectionCount.ageMin} min ago${l.connectionCount.sure ? '' : ` ${UNSURE_COUNT}`}` : ''
  const asOperator = s.readAsOperator ? ` (${s.readAsOperator} read as the operator)` : ''
  const owed = s.owed ? `${s.owed} owed, oldest ${s.oldestOwedAgeMin} min` : '0 owed'
  const conversations = `${s.conversations} conversation${s.conversations === 1 ? '' : 's'}${asOperator} · ${owed}`
  // What to do, said with the fact: Slack's reason names the scope; the fix is the manifest and a reinstall.
  const unreadable = (a: AppHealthView, id: string) => a.probeError ? [`membership unreadable (${a.probeError}) · fix: add the scope Slack names (hydra slack manifest ${id}), reinstall`] : []
  const late = (s.owedLate ?? []).map(o => `  owed ${o.count} to ${o.to ?? 'no target'} in ${o.conversation}, oldest ${o.oldestAgeMin} min (past ${s.owedLateAfterMin ?? '?'} min): ${o.cause}`)
  late.push(...tokenLine(s.configToken))
  const ids = Object.keys(s.apps ?? {})
  if (ids.length <= 1 && (ids.length === 0 || ids[0] === 'default')) {
    const l = s.listener
    const lacks = l?.missingScopes?.length ? ` · missing ${l.missingScopes.map(m => `${m.any.join(' or ')} (${m.option})`).join('; ')}` : ''
    return [`slack connector: ${stateOf(l)}${catchUpOf(l)}${eventsOffOf(l)}${countOf(l)} · ${conversations}${lacks}`, ...(l ? unreadable(l, 'default').map(x => `  ${l.name ?? 'default'}: ${x}`) : []), ...late]
  }
  const lines = [`slack connector: ${ids.length} app${ids.length === 1 ? '' : 's'} · ${conversations}`]
  for (const id of ids) {
    const a = s.apps![id]
    const parts = a.tokens && !a.tokens.ok ? [`off · ${a.tokens.why}`] : [
      stateOf(a),
      ...(a.lastActivityAgeMin !== null ? [`last event ${a.lastActivityAgeMin} min ago`] : []),
      catchUpOf(a).replace(/^ · /, '') || 'catch-up not yet run',
      ...[eventsOffOf(a), countOf(a)].filter(Boolean).map(x => x.replace(/^ · /, '')),
      a.missingScopes === null || a.missingScopes === undefined ? 'scopes unchecked' : a.missingScopes.length ? `missing ${a.missingScopes.map(m => `${m.any.join(' or ')} (${m.option})`).join('; ')}` : 'scopes ok',
      ...unreadable(a, id),
    ]
    lines.push(`  ${a.name ?? id}: ${parts.join(' · ')}`)
  }
  return [...lines, ...late]
}
