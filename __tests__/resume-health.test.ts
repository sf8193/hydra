import { describe, test, expect } from 'bun:test'
import { classifyResumeFailure } from '../sessions/resume-health.js'

describe('classifyResumeFailure', () => {
  test('exit file not known: unknown while the session may run, kill once it is known gone', () => {
    expect(classifyResumeFailure({ tmuxAlive: true, exitMarker: 'unknown' })).toBe('unknown')
    expect(classifyResumeFailure({ tmuxAlive: false, exitMarker: 'unknown' })).toBe('kill')
  })

  test('tmux dead, no exit marker → kill (everything gone)', () => {
    expect(classifyResumeFailure({ tmuxAlive: false, exitMarker: 'absent' })).toBe('kill')
  })

  test('tmux dead, exit marker present → kill (claude exited)', () => {
    expect(classifyResumeFailure({ tmuxAlive: false, exitMarker: 'present' })).toBe('kill')
  })

  test('tmux alive, exit marker present → kill (claude exited, shell lingering)', () => {
    expect(classifyResumeFailure({ tmuxAlive: true, exitMarker: 'present' })).toBe('kill')
  })

  test('tmux alive, no exit marker, path configured → orphan (claude running, bridge not connected)', () => {
    expect(classifyResumeFailure({ tmuxAlive: true, exitMarker: 'absent' })).toBe('orphan')
  })

  test('tmux alive, no exit marker, path NOT configured → kill (cannot verify liveness)', () => {
    expect(classifyResumeFailure({ tmuxAlive: true, exitMarker: 'unconfigured' })).toBe('kill')
  })
})
