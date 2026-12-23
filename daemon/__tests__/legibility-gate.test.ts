// End-to-end daemon tests for report_legibility_gate (mod-enabled engines) and the daemon-side
// legibility gate (non-mod engines like agy/Codex/omp): off by default, enabled via [experiments] legibility_gate,
// works across every session kind, and appends JSONL under <state dir>/legibility-gate.jsonl.
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'fs'
import { executeTool } from '../../app/bridge-dispatch.js'
import { _resetDaemonLegibilityState, withDaemonLegibilityGate } from '../../app/legibility-gate.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { legibilityLogPath } from '../../infra/legibility-log.js'
import * as access from '../../sessions/access.js'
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
  _resetDaemonLegibilityState()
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

describe('daemon-side legibility gate (non-mod engines)', () => {
  const stubGateway = () => {
    const sent: string[] = []
    let msgSeq = 0
    const spies = [
      spyOn(access, 'channelPolicy').mockImplementation((() => ({ allowed: true })) as any),
      spyOn(gateway, 'send').mockImplementation((async (_ch: string, text: string) => { sent.push(text); return { id: `m-${++msgSeq}` } }) as any),
      spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, isDM: false, parentId: 'p-1' })) as any),
      spyOn(gateway, 'getMessageUrl').mockImplementation(((ch: string, id: string) => `https://discord.com/channels/1/${ch}/${id}`) as any),
      spyOn(gateway, 'getThreadUrl').mockImplementation((async (id: string) => `https://discord.com/channels/1/${id}`) as any),
    ]
    return { sent, restore: () => { for (const s of spies) s.mockRestore() } }
  }

  test('full path: agy-engine reply over 1,200 chars is blocked once, then resend passes and logs before/after', async () => {
    cleanLog()
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })
    mk('agy-1', 'tide', { engine: 'agy' })
    const gw = stubGateway()
    const longText = ['**Release verification complete.**', ...Array.from({ length: 32 }, (_, i) => `- Check ${i + 1}: all assertions passed cleanly.`)].join('\n')
    const revisedText = ['**Release verification complete.**', ...Array.from({ length: 12 }, (_, i) => `- Check ${i + 1}: passed cleanly.`)].join('\n')
    expect(longText.length).toBeGreaterThan(1200)
    try {
      setSystemTime(new Date('2026-12-23T19:00:00.000Z'))
      const r1 = await executeTool('reply', { chat_id: 'th-agy-1', text: longText, progress: null }, 'agy-1')
      expect(r1.isError).toBe(true)
      expect(r1.content[0]?.text).toContain('Legibility gate (Layer 2')
      expect(r1.content[0]?.text).not.toStartWith('reply failed:')
      expect(gw.sent).toHaveLength(0)

      setSystemTime(new Date('2026-12-23T19:00:10.000Z'))
      const r2 = await executeTool('reply', { chat_id: 'th-agy-1', text: revisedText, progress: null }, 'agy-1')
      expect(r2.isError).toBeFalsy()
      expect(r2.content[0]?.text).toContain('sent (id: m-1)')
      expect(gw.sent).toEqual([revisedText])

      const lines = readFileSync(legibilityLogPath(STATE_DIR), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(lines).toEqual([
        {
          ts: '2026-12-23T19:00:00.000Z',
          session: 'tide',
          tool: 'reply',
          audience: 'operator',
          layer: 2,
          rules_fired: [],
          hard_rules_fired: [],
          soft_rules_fired: [],
          len_before: longText.length,
          first_line_before: '**Release verification complete.**',
          text_before: longText,
          passed: false,
        },
        {
          ts: '2026-12-23T19:00:10.000Z',
          session: 'tide',
          tool: 'reply',
          audience: 'operator',
          layer: 2,
          rules_fired: [],
          hard_rules_fired: [],
          soft_rules_fired: [],
          len_before: longText.length,
          first_line_before: '**Release verification complete.**',
          text_before: longText,
          passed: true,
          len_after: revisedText.length,
          first_line_after: '**Release verification complete.**',
          text_after: revisedText,
          changed: true,
        },
      ])
    } finally {
      gw.restore()
    }
  })

  test('soft notes append to successful tool results; short messages and off-gate calls are skipped; Claude sessions are not double-gated', async () => {
    cleanLog()
    mk('agy-soft', 'tide-soft', { engine: 'agy' })
    mk('claude-1', 'otter', { engine: 'claude' })
    const gw = stubGateway()
    const unbolded = `Plain unbolded summary line.\n${'- Short bullet with clean facts.\n'.repeat(8)}`
    const bareUrl = `**Summary.**\nSee https://example.com/bare-link\n${'- Short bullet with clean facts.\n'.repeat(6)}`
    try {
      // Gate off: agy bad message passes untouched.
      const off = await executeTool('reply', { chat_id: 'th-agy-soft', text: bareUrl, progress: null }, 'agy-soft')
      expect(off.isError).toBeFalsy()
      expect(existsSync(legibilityLogPath(STATE_DIR))).toBe(false)

      _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })

      // Claude session (runsHydraMod: true) is NOT gated daemon-side (its mod hook handles it).
      const claudeRes = await executeTool('reply', { chat_id: 'th-claude-1', text: bareUrl, progress: null }, 'claude-1')
      expect(claudeRes.isError).toBeFalsy()
      expect(existsSync(legibilityLogPath(STATE_DIR))).toBe(false)

      // Short agy message (<200 chars) is skipped.
      const shortRes = await executeTool('reply', { chat_id: 'th-agy-soft', text: 'Sure, see https://example.com', progress: null }, 'agy-soft')
      expect(shortRes.isError).toBeFalsy()
      expect(existsSync(legibilityLogPath(STATE_DIR))).toBe(false)

      // Soft-only agy message passes and appends the soft note to the tool result.
      const softRes = await executeTool('reply', { chat_id: 'th-agy-soft', text: unbolded, progress: null }, 'agy-soft')
      expect(softRes.isError).toBeFalsy()
      expect(softRes.content[0]?.text).toContain('sent (id:')
      expect(softRes.content[0]?.text).toContain('Legibility note (soft, message was sent)')
      expect(softRes.content[0]?.text).toContain('first line must be bold')
    } finally {
      gw.restore()
    }
  })

  test('fails open when gate evaluation throws or session record names an unknown engine', async () => {
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })
    mk('agy-err', 'tide-err', { engine: 'agy' })
    mk('unknown-eng', 'tide-unknown', { engine: 'mystery-engine' })
    const badArgs = {
      get chat_id(): string { throw new Error('boom') },
      text: 'x'.repeat(250),
    }
    let ran = 0
    const res = await withDaemonLegibilityGate('agy-err', 'reply', badArgs, async () => {
      ran++
      return { content: [{ type: 'text', text: 'sent (id: ok)' }] }
    })
    expect(ran).toBe(1)
    expect(res).toEqual({ content: [{ type: 'text', text: 'sent (id: ok)' }] })

    const resUnknown = await withDaemonLegibilityGate('unknown-eng', 'reply', { chat_id: '1', text: 'x'.repeat(250) }, async () => {
      ran++
      return { content: [{ type: 'text', text: 'sent (id: ok-unknown)' }] }
    })
    expect(ran).toBe(2)
    expect(resUnknown).toEqual({ content: [{ type: 'text', text: 'sent (id: ok-unknown)' }] })
  })
})
