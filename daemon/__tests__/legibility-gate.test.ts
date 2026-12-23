// End-to-end daemon tests for report_legibility_gate: off by default, enabled via [experiments] legibility_gate,
// works across every session kind, and appends JSONL under <state dir>/legibility-gate.jsonl.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'fs'
import { executeTool } from '../../app/bridge-dispatch.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { STATE_DIR } from '../../infra/config.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { legibilityLogPath } from '../../infra/legibility-log.js'
import { registry } from '../../sessions/registry.js'
import { isToolAllowed } from '../../sessions/tool-surface.js'
import { confinementIdFor } from '../../app/restricted.js'

process.stderr.write = (() => true) as any

const ids: string[] = []
const mk = (id: string, tmuxName: string, extra: Record<string, unknown> = {}) => {
  ids.push(id)
  registry.set(id, {
    sessionId: id, tmuxName, topic: 't', threadId: `th-${id}`, createdAt: Date.now(), lastActive: Date.now(),
    listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType: 'thread_owner', ...extra,
  } as any)
}

const cleanLog = () => { try { rmSync(legibilityLogPath(STATE_DIR), { force: true }) } catch {} }

afterEach(() => {
  setSystemTime()
  _setHydraConfigForTesting(undefined)
  while (ids.length) registry.delete(ids.pop()!)
  cleanLog()
})

const SAMPLE_TEXT_BEFORE = `Sure, checking now.\n${'detail '.repeat(40)}`
const SAMPLE_TEXT_AFTER = `**Bold answer.**\n${'detail '.repeat(35)}`

const SAMPLE_ARGS = {
  tool: 'reply',
  audience: 'operator',
  layer: 1,
  rules_fired: ['no_filler', 'first_line_bold'],
  hard_rules_fired: ['no_filler'],
  soft_rules_fired: ['first_line_bold'],
  len_before: SAMPLE_TEXT_BEFORE.length,
  first_line_before: 'Sure, checking now.',
  text_before: SAMPLE_TEXT_BEFORE,
  passed: false,
}

describe('report_legibility_gate', () => {
  test('off by default: refused at isToolAllowed and executeTool, writes nothing', async () => {
    cleanLog()
    mk('lg-off', 'otter')
    expect(isToolAllowed('lg-off', 'report_legibility_gate')).toBe(false)
    const r = await executeTool('report_legibility_gate', SAMPLE_ARGS, 'lg-off')
    expect(r.isError).toBe(true)
    expect(existsSync(legibilityLogPath(STATE_DIR))).toBe(false)
  })

  test('when enabled: records deny and pass-after-deny entries with full text_before/text_after, audience, hard/soft rules, session name and daemon timestamp', async () => {
    cleanLog()
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })
    mk('lg-on', 'otter')
    setSystemTime(new Date('2026-12-23T18:10:00.000Z'))

    const r1 = await executeTool('report_legibility_gate', SAMPLE_ARGS, 'lg-on')
    expect(r1.isError).toBeFalsy()

    setSystemTime(new Date('2026-12-23T18:10:15.000Z'))
    const r2 = await executeTool('report_legibility_gate', {
      ...SAMPLE_ARGS,
      passed: true,
      len_after: SAMPLE_TEXT_AFTER.length,
      first_line_after: '**Bold answer.**',
      text_after: SAMPLE_TEXT_AFTER,
      changed: true,
    }, 'lg-on')
    expect(r2.isError).toBeFalsy()

    const lines = readFileSync(legibilityLogPath(STATE_DIR), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toEqual([
      {
        ts: '2026-12-23T18:10:00.000Z',
        session: 'otter',
        tool: 'reply',
        audience: 'operator',
        layer: 1,
        rules_fired: ['no_filler', 'first_line_bold'],
        hard_rules_fired: ['no_filler'],
        soft_rules_fired: ['first_line_bold'],
        len_before: SAMPLE_TEXT_BEFORE.length,
        first_line_before: 'Sure, checking now.',
        text_before: SAMPLE_TEXT_BEFORE,
        passed: false,
      },
      {
        ts: '2026-12-23T18:10:15.000Z',
        session: 'otter',
        tool: 'reply',
        audience: 'operator',
        layer: 1,
        rules_fired: ['no_filler', 'first_line_bold'],
        hard_rules_fired: ['no_filler'],
        soft_rules_fired: ['first_line_bold'],
        len_before: SAMPLE_TEXT_BEFORE.length,
        first_line_before: 'Sure, checking now.',
        text_before: SAMPLE_TEXT_BEFORE,
        passed: true,
        len_after: SAMPLE_TEXT_AFTER.length,
        first_line_after: '**Bold answer.**',
        text_after: SAMPLE_TEXT_AFTER,
        changed: true,
      },
    ])
  })

  test('works across main, restricted specialist, and write-confined sessions', async () => {
    cleanLog()
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })
    const w = { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] }
    mk('lg-restricted', 'helpdesk', { policy: { specialist: 'helpdesk', restricted: true, id: 'r' } })
    mk('lg-confined', 'assistant', { policy: { specialist: 'assistant', restricted: false, canOnlyWriteTo: w, id: confinementIdFor(w) } })

    for (const id of ['main', 'lg-restricted', 'lg-confined']) {
      const r = await executeTool('report_legibility_gate', {
        tool: 'reply', audience: 'operator', rules_fired: [], hard_rules_fired: [], soft_rules_fired: [],
        len_before: 210, first_line_before: '**Done.**', text_before: 'must not be written for plain passes', passed: true,
      }, id)
      expect(r.isError, id).toBeFalsy()
    }

    const lines = readFileSync(legibilityLogPath(STATE_DIR), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines.map(l => l.session)).toEqual(['main', 'helpdesk', 'assistant'])
    expect(lines.every(l => l.layer === null && l.passed === true && l.audience === 'operator' && l.text_before === undefined && l.text_after === undefined)).toBe(true)
  })
})
