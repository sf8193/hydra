import { describe, test, expect, beforeEach } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { checkIdempotency, registerIdempotency, updateIdempotency, clearIdempotency, getIdempotencyEntry, listIdempotencyEntries } from '../../infra/idempotency.js'
import { STATE_DIR } from '../../infra/config.js'

// Note: these tests operate on the live idempotency registry.
// We use unique keys per test to avoid cross-test interference.

const PREFIX = `test-${Date.now()}-`

describe('idempotency', () => {
  test('checkIdempotency returns not blocked for unknown key', () => {
    const result = checkIdempotency(`${PREFIX}unknown`)
    expect(result.blocked).toBe(false)
  })

  test('registerIdempotency then check returns blocked', () => {
    const key = `${PREFIX}register-then-check`
    registerIdempotency(key, 'session-1')
    const result = checkIdempotency(key)
    expect(result.blocked).toBe(true)
    if (result.blocked) {
      expect(result.entry.sessionId).toBe('session-1')
      expect(result.entry.status).toBe('spawned')
    }
  })

  test('failed status allows re-spawn', () => {
    const key = `${PREFIX}failed-allows-respawn`
    registerIdempotency(key, 'session-2')
    updateIdempotency(key, { status: 'failed' })
    const result = checkIdempotency(key)
    expect(result.blocked).toBe(false)
  })

  test('completed status blocks re-spawn', () => {
    const key = `${PREFIX}completed-blocks`
    registerIdempotency(key, 'session-3')
    updateIdempotency(key, { status: 'completed' })
    const result = checkIdempotency(key)
    expect(result.blocked).toBe(true)
  })

  test('timed_out status allows re-spawn', () => {
    const key = `${PREFIX}timed-out-allows`
    registerIdempotency(key, 'session-4')
    updateIdempotency(key, { status: 'timed_out' })
    const result = checkIdempotency(key)
    expect(result.blocked).toBe(false)
  })

  test('getIdempotencyEntry returns entry', () => {
    const key = `${PREFIX}get-entry`
    registerIdempotency(key, 'session-5')
    const entry = getIdempotencyEntry(key)
    expect(entry).toBeDefined()
    expect(entry!.key).toBe(key)
    expect(entry!.sessionId).toBe('session-5')
  })

  test('getIdempotencyEntry returns undefined for unknown key', () => {
    const entry = getIdempotencyEntry(`${PREFIX}nonexistent`)
    expect(entry).toBeUndefined()
  })

  test('listIdempotencyEntries includes registered entries', () => {
    const key = `${PREFIX}list-test`
    registerIdempotency(key, 'session-6')
    const entries = listIdempotencyEntries()
    const found = entries.find(e => e.key === key)
    expect(found).toBeDefined()
  })

  test('clearIdempotency removes entry', () => {
    const key = `${PREFIX}clear-test`
    registerIdempotency(key, 'session-8')
    expect(clearIdempotency(key)).toBe(true)
    const result = checkIdempotency(key)
    expect(result.blocked).toBe(false)
  })

  test('clearIdempotency returns false for unknown key', () => {
    expect(clearIdempotency(`${PREFIX}no-such-key`)).toBe(false)
  })

  test('expired entries are pruned on check', async () => {
    const key = `${PREFIX}expired`
    registerIdempotency(key, 'session-7', 1) // 1ms TTL
    await Bun.sleep(5)
    const result = checkIdempotency(key)
    expect(result.blocked).toBe(false)
  })

  test("an older build's keyed Slack post records (`posted`) are not read, so health counts only the keys guarding a spawn or a delivery, and are kept on disk for a build put back", async () => {
    const path = join(STATE_DIR, 'idempotency.json')
    const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined
    const now = Date.now()
    const deliver = { key: `${PREFIX}deliver`, sessionId: 's', status: 'completed', createdAt: now, expiresAt: now + 60_000 }
    const oldPost = { key: 'slack-post:C1:9.000001:job-1:v1', sessionId: 'cli', status: 'partial', createdAt: now, expiresAt: now + 60_000, posted: { channel: 'C1', threadTs: '9.000001', ts: '9.000002', files: [] } }
    writeFileSync(path, JSON.stringify([deliver, oldPost]))
    try {
      const fresh = await import(`../../infra/idempotency.js?load=${now}`) as typeof import('../../infra/idempotency.js')
      expect(fresh.listIdempotencyEntries().map(e => e.key)).toEqual([deliver.key])
      fresh.registerIdempotency(`${PREFIX}after`, 's')
      expect(JSON.parse(readFileSync(path, 'utf8')).map((e: { key: string }) => e.key)).toEqual([deliver.key, `${PREFIX}after`, oldPost.key])
    } finally { if (before === undefined) rmSync(path, { force: true }); else writeFileSync(path, before) }
  })
})
