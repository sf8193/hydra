import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { appendLegibilityLog, legibilityLogPath, type LegibilityLogEntry } from '../legibility-log.js'

describe('legibility-log', () => {
  test('appends one JSONL line per entry under <stateDir>/legibility-gate.jsonl with hard and soft rules separate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hydra-legib-'))
    try {
      const deny: LegibilityLogEntry = {
        ts: '2026-12-23T18:00:00.000Z',
        session: 'otter',
        tool: 'reply',
        audience: 'operator',
        layer: 1,
        rules_fired: ['no_filler', 'first_line_bold'],
        hard_rules_fired: ['no_filler'],
        soft_rules_fired: ['first_line_bold'],
        len_before: 245,
        first_line_before: 'Sure, checking now.',
        text_before: 'Sure, checking now.\nFull body of denied message.',
        passed: false,
      }
      const pass: LegibilityLogEntry = {
        ts: '2026-12-23T18:00:12.000Z',
        session: 'otter',
        tool: 'reply',
        audience: 'operator',
        layer: 1,
        rules_fired: ['no_filler', 'first_line_bold'],
        hard_rules_fired: ['no_filler'],
        soft_rules_fired: ['first_line_bold'],
        len_before: 245,
        first_line_before: 'Sure, checking now.',
        text_before: 'Sure, checking now.\nFull body of denied message.',
        passed: true,
        len_after: 210,
        first_line_after: '**PR #1295 passes all checks.**',
        text_after: '**PR #1295 passes all checks.**\nFull body of rewritten message.',
        changed: true,
      }
      appendLegibilityLog(deny, dir)
      appendLegibilityLog(pass, dir)

      const lines = readFileSync(legibilityLogPath(dir), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(2)
      expect(JSON.parse(lines[0]!)).toEqual(deny)
      expect(JSON.parse(lines[1]!)).toEqual(pass)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('fails open without throwing when the state dir cannot be written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hydra-legib-err-'))
    try {
      const notADir = join(dir, 'blocker')
      writeFileSync(notADir, 'x')
      const entry: LegibilityLogEntry = {
        ts: '2026-12-23T18:00:00.000Z',
        session: 'main',
        tool: 'reply',
        audience: 'operator',
        layer: null,
        rules_fired: [],
        hard_rules_fired: [],
        soft_rules_fired: [],
        len_before: 212,
        first_line_before: '**Done.**',
        passed: true,
      }
      expect(() => appendLegibilityLog(entry, notADir)).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
