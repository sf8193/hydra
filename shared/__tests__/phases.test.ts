// Where a case stands: a closed phase, or one per track, drawn as a dot and a tag. The label stays as it was for an item that sends no phase.
import { describe, expect, test } from 'bun:test'
import { readPhase, tagOf } from '../phases.js'
import { parseProgress, storedParts } from '../../app/progress.js'

describe('phase', () => {
  test('each phase has its dot; two tracks read both, and the dot is the one further behind', () => {
    expect(['investigating', 'deciding', 'fixing', 'remediating', 'fixed', 'complete'].map(p => tagOf({ phase: [p as never] }).dot)).toEqual(['🔴', '🟠', '🟡', '🔵', '🟢', '🟢'])
    expect(tagOf({ phase: ['fixed', 'deciding'] })).toEqual({ dot: '🟠', text: 'fixed · deciding' })
  })
  test('no phase: no dot, and the label alone, as before; a trouble hydra put in the label comes first', () => {
    expect(tagOf({ label: 'cause fixed · impact restoring' })).toEqual({ text: 'cause fixed · impact restoring' })
    expect(tagOf({})).toEqual({})
    expect(tagOf({ label: '⚠ Needs you', phase: ['fixing'] })).toEqual({ dot: '🟡', text: '⚠ Needs you · fixing' })
  })
  test('read: one phase or a list of one or two; anything else is refused', () => {
    expect(readPhase('fixing')).toEqual({ phase: ['fixing'] })
    expect(readPhase(['fixed', 'deciding'])).toEqual({ phase: ['fixed', 'deciding'] })
    expect(readPhase(undefined)).toEqual({})
    for (const bad of ['RCA fixed', [], ['fixed', 'deciding', 'fixing'], 3]) expect('why' in readPhase(bad)).toBe(true)
  })
  test('a sent phase is kept on the item; a bad one refuses the overview, naming the item', () => {
    const sent = (phase: unknown) => parseProgress({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', overview: { items: [{ key: 'INC-1', move: 'check it', holder: 'me', phase }] } } as never, 5)
    const ok = sent(['fixed', 'deciding'])
    expect(ok.kind === 'set' && ok.progress.overview!.items[0]!.phase).toEqual(['fixed', 'deciding'])
    const bad = sent('done')
    expect(bad.kind === 'set' && bad.refused).toMatch(/item INC-1: phase must be one of investigating, deciding, fixing, remediating, fixed, complete/)
  })
  test('a session\'s own progress takes optional phase with the same check; invalid refuses the progress, omitting clears it, storedParts names it', () => {
    const one = parseProgress({ in_flight: 'patching', next: 'open PR', needs_you: [], holder: 'me', phase: 'fixing' }, 10)
    expect(one.kind).toBe('set')
    if (one.kind === 'set') {
      expect(one.progress.phase).toEqual(['fixing'])
      expect(storedParts(one.progress)).toContain('phase')
    }
    const two = parseProgress({ in_flight: 'restoring', next: '', needs_you: [], holder: 'me', phase: ['fixed', 'deciding'] }, 20)
    expect(two.kind === 'set' && two.progress.phase).toEqual(['fixed', 'deciding'])
    const cleared = parseProgress({ in_flight: 'done', next: 'report', needs_you: [], holder: 'me' }, 30, two.kind === 'set' ? two.progress : undefined)
    expect(cleared.kind === 'set' && 'phase' in cleared.progress).toBe(false)
    for (const bad of ['done', [], ['fixed', 'deciding', 'fixing'], 3]) {
      const r = parseProgress({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', phase: bad }, 40)
      expect(r.kind).toBe('invalid')
      if (r.kind === 'invalid') expect(r.why).toMatch(/^phase must be one of investigating, deciding, fixing, remediating, fixed, complete/)
    }
  })
  // Guards: a sessions file a later build wrote, read after a rollback, throwing on a phase this build does not know and taking /action_items down.
  test('a stored phase this build does not know is skipped, not drawn and not thrown on', () => {
    expect(tagOf({ phase: ['fixed', 'shipped'] as never })).toEqual({ dot: '🟢', text: 'fixed' })
    expect(tagOf({ label: 'cause found', phase: ['shipped'] as never })).toEqual({ text: 'cause found' })
    expect(tagOf({ phase: 'fixed' as never })).toEqual({})
  })
})
