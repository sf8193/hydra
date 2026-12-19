// What the decision tests share: a question and its close, the operator's config (decisions on), and the log read back.
import { readFileSync } from 'fs'
import { join } from 'path'
import { DECISIONS_LOG, type Asked, type Closed } from '../../infra/decision-log.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'

export const asked: Asked = { event: 'asked', id: '0123456789', session: 'sloth', thread: 't1', messageId: 'm1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', at: '2026-12-13T00:00:00Z' }
/** The operator tapped (b), the option the session did not pick. */
export const closed: Closed = { event: 'closed', id: '0123456789', how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first', at: '2026-12-13T00:01:00Z' }, at: '2026-12-13T00:01:00Z' }
export const NOW = Date.parse('2026-12-13T00:30:00Z')
export const operatorConfig = () => _setHydraConfigForTesting({ decisions: { enabled: true }, operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
  people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } } } as HydraConfig)
export const logOf = (dir: string) => readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
export const opMessage = (at: string) => async (_t: string, id: string) => ({ id, authorId: '100', authorUsername: 'x', content: 'b', attachmentCount: 0, createdAt: new Date(at) })
