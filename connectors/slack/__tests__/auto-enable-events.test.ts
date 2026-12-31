import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { atomicWriteFileSync } from '../../../infra/atomic-write.js'
import { nowMs } from '../../../shared/clock.js'
import { autoEnableIn, MAX_TRIES_A_DAY, SETTLE_MS, type Shutoff } from '../auto-enable-events.js'
import { callSlack, configTokenPath } from '../config-token.js'
import { MANIFEST, rig as makeRig, type Rig } from './fake-slack-config.js'

const APP = 'A0ACME'
const HOUR = 60 * 60_000
const rigs: Rig[] = []
afterEach(() => { for (const r of rigs.splice(0)) rmSync(r.dir, { recursive: true, force: true }) })
const rig = (o: Parameters<typeof makeRig>[0] = {}) => { const r = makeRig(o); rigs.push(r); return r }
const off = (r: Rig, over: Partial<Shutoff> = {}) => r.on.shutoff({ appId: APP, connections: 1, missedAt: r.now(), lastChance: false, stillOff: () => true, ...over })
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

describe('switching live events back on', () => {
  test('sends back exactly the settings it exported, and keeps a private copy of them', async () => {
    const r = rig()
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(r.slack.calls.map(c => c.method)).toEqual(['tooling.tokens.rotate', 'apps.manifest.export', 'apps.manifest.update'])
    const [update] = r.slack.of('apps.manifest.update')
    expect(update.fields.app_id).toBe(APP)
    expect(update.fields.manifest).toBe(JSON.stringify(MANIFEST))
    expect(update.bearer).toBe('Bearer xoxe.xoxp-1-ACCESS1')
    expect(read(r.files.manifest(APP))).toEqual(MANIFEST)
    for (const f of [r.files.manifest(APP), r.files.token, r.files.record]) expect(statSync(f).mode & 0o777).toBe(0o600)
  })

  test('with no token nothing is asked of Slack and nothing is written', async () => {
    const r = rig({ token: null })
    expect(await off(r)).toEqual({ did: 'not-set-up' })
    expect(r.slack.calls).toEqual([])
    expect(existsSync(r.files.record)).toBe(false)
    expect(r.on.tokenHealth()).toBeNull()
  })

  test('a token the operator deleted is no token, whatever was tried before', async () => {
    const r = rig()
    await off(r)
    rmSync(r.files.token)
    expect(r.on.waiting(APP)).toBe(false)
    expect(await off(r, { missedAt: r.now() + SETTLE_MS })).toEqual({ did: 'not-set-up' })
    expect(await off(r, { appId: undefined })).toEqual({ did: 'not-set-up' })
  })

  test('an extra connection is not a shutoff; a count of one, or none that is sure, is no reason to wait', async () => {
    const r = rig()
    expect(await off(r, { connections: 2 })).toEqual({ did: 'extra-connection' })
    expect(r.slack.calls).toEqual([])
    expect(await off(r, { connections: null })).toEqual({ did: 'waiting' })
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
  })

  for (const [why, manifest] of [
    ['list no events', { settings: { socket_mode_enabled: true } }],
    ['list no events', { settings: { event_subscriptions: { bot_events: [] }, socket_mode_enabled: true } }],
    ['Socket Mode is off', { settings: { ...MANIFEST.settings, socket_mode_enabled: false } }],
    ['Socket Mode is off', { settings: { event_subscriptions: MANIFEST.settings.event_subscriptions } }],
  ] as const) test(`refuses settings that would not turn events on: ${why} (${JSON.stringify(manifest).length})`, async () => {
    const r = rig({ manifest })
    expect(await off(r)).toMatchObject({ did: 'failed', why: expect.stringContaining(why) })
    expect(r.slack.of('apps.manifest.update')).toEqual([])
    expect(existsSync(r.files.record)).toBe(false) // no try was used
  })

  test('an export with no settings in it is said as that, and says which setting to turn on when one is off', async () => {
    const r = rig()
    r.slack.manifest = undefined
    expect(await off(r)).toEqual({ did: 'failed', why: 'Slack returned no settings for the app' })
    r.slack.manifest = { settings: { socket_mode_enabled: true } }
    expect(await off(r)).toMatchObject({ turnOn: 'events' })
    r.slack.manifest = { settings: { ...MANIFEST.settings, socket_mode_enabled: false } }
    expect(await off(r)).toMatchObject({ turnOn: 'socket-mode' })
  })

  test('an event that arrives while it asks Slack stops it before the update', async () => {
    const r = rig()
    let live = false
    r.slack.during = m => { if (m === 'apps.manifest.export') live = true }
    expect(await off(r, { stillOff: () => !live })).toEqual({ did: 'waiting' })
    expect(r.slack.of('apps.manifest.update')).toEqual([])
  })
})

describe('a try is proven only by a live event', () => {
  test('ok from Slack is not success: it waits, and a live event ends it once', async () => {
    const r = rig()
    await off(r)
    expect(r.on.waiting(APP)).toBe(true)
    expect(r.on.heardLive(APP)).toBe(true)
    expect(r.on.heardLive(APP)).toBe(false)
    expect(r.on.waiting(APP)).toBe(false)
  })

  test('a restart between the update and the proof still ends in one answer', async () => {
    const r = rig()
    await off(r)
    r.restart()
    expect(r.on.heardLive(APP)).toBe(true)
    r.restart()
    expect(r.on.heardLive(APP)).toBe(false)
  })

  test(`a missed message counts against a try only from ${SETTLE_MS / 60_000} minutes after it`, async () => {
    const r = rig()
    const sentAt = r.now()
    await off(r)
    r.tick(10 * 60_000)
    expect(await off(r, { missedAt: sentAt + SETTLE_MS - 1 })).toEqual({ did: 'waiting' })
    expect(await off(r, { missedAt: sentAt + SETTLE_MS })).toMatchObject({ did: 'failed', why: expect.stringContaining('nothing has arrived live since') })
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
    expect(r.on.heardLive(APP)).toBe(false) // whoever turned them on after that, it was not this try
  })

  for (const [answer, says] of [['ratelimited', 'Slack answered "ratelimited" to apps.manifest.update'], ['429', 'Slack answered HTTP 429 to apps.manifest.update']]) test(`an update Slack rate-limits (${answer}) was not a try: the next pass sends it again, and the last says why`, async () => {
    const r = rig()
    r.slack.fail['apps.manifest.update'] = answer
    for (let n = 0; n < 3; n++) expect(await off(r)).toEqual({ did: 'waiting' })
    expect(read(r.files.record)).toEqual({ [APP]: { tries: [], lastTry: null } })
    expect(r.on.waiting(APP)).toBe(false)
    expect(await off(r, { lastChance: true })).toEqual({ did: 'failed', why: says })
    delete r.slack.fail['apps.manifest.update']
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(r.on.waiting(APP)).toBe(true)
  })

  test('an event during an update Slack then refuses ends the shutoff: nothing is held against the app', async () => {
    const r = rig()
    r.slack.fail['apps.manifest.update'] = 'app_edit_disabled'
    r.slack.during = m => { if (m === 'apps.manifest.update') r.on.heardLive(APP) }
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(read(r.files.record)[APP].lastTry).toBeNull()
  })

  test('an update with no clear answer is a try like any other; one Slack refused is not waited for', async () => {
    const r = rig()
    r.slack.fail['apps.manifest.update'] = 'hang'
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(r.on.waiting(APP)).toBe(true)
    const no = rig()
    no.slack.fail['apps.manifest.update'] = 'app_edit_disabled'
    expect(await off(no)).toEqual({ did: 'failed', why: 'Slack answered "app_edit_disabled" to apps.manifest.update' })
    no.restart()
    expect(await off(no)).toEqual({ did: 'failed', why: 'Slack answered "app_edit_disabled" to apps.manifest.update' }) // the same reason after a restart
    expect(no.on.waiting(APP)).toBe(false)
    expect(no.on.heardLive(APP)).toBe(false)
  })
})

describe('limits', () => {
  test('one try per shutoff, across a restart, until events have come live', async () => {
    const r = rig()
    await off(r)
    r.restart()
    r.tick(HOUR)
    expect(await off(r)).toMatchObject({ did: 'failed' })
    r.restart()
    expect(await off(r)).toMatchObject({ did: 'failed' })
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
    r.on.heardLive(APP)
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(r.slack.of('apps.manifest.update')).toHaveLength(2)
  })

  test(`at most ${MAX_TRIES_A_DAY} in 24 hours, across a restart, for each app on its own`, async () => {
    const r = rig()
    for (let n = 0; n < MAX_TRIES_A_DAY; n++) { await off(r); r.on.heardLive(APP); r.tick(HOUR); r.restart() }
    expect(await off(r)).toMatchObject({ did: 'failed', why: expect.stringContaining('already tried 2 times in 24 hours') })
    expect(r.slack.of('apps.manifest.update')).toHaveLength(MAX_TRIES_A_DAY)
    expect(await off(r, { appId: 'A0OTHER' })).toEqual({ did: 'waiting' })
    r.tick(23 * HOUR - HOUR) // 24 hours after the first
    expect(await off(r)).toEqual({ did: 'waiting' })
  })

  test('a try is counted before it is sent, and one that cannot be counted is not sent', async () => {
    const r = rig()
    let onDisk: unknown
    r.slack.during = m => { if (m === 'apps.manifest.update') onDisk = read(r.files.record) }
    await off(r)
    expect(onDisk).toEqual({ [APP]: { tries: [r.now()], lastTry: 'sent' } })
    const full = rig()
    full.dies.add(full.files.record)
    expect(await off(full)).toMatchObject({ did: 'failed', why: expect.stringContaining('its own record') })
    expect(full.slack.of('apps.manifest.update')).toEqual([])
  })

  test('a record that cannot be read sends nothing, and does not stop messages', async () => {
    const r = rig()
    writeFileSync(r.files.record, '{')
    expect(await off(r)).toMatchObject({ did: 'failed' })
    expect(r.slack.calls).toEqual([])
    expect(r.on.heardLive(APP)).toBe(false)
    expect(r.on.waiting(APP)).toBe(false)
  })
})

describe('the token', () => {
  test('is renewed for each try, and the new one is on disk before the access token is used', async () => {
    const r = rig()
    let kept: unknown
    r.slack.during = m => { if (m === 'apps.manifest.export') kept = read(r.files.token) }
    await off(r)
    expect(kept).toEqual({ refreshToken: 'xoxe-1-NEXT1', renewedAt: r.now() })
    expect(r.on.tokenHealth()).toEqual({ renewedAt: r.now(), refused: false })
    r.on.heardLive(APP)
    await off(r)
    expect(r.slack.of('tooling.tokens.rotate').map(c => c.fields.refresh_token)).toEqual(['xoxe-1-FIRST', 'xoxe-1-NEXT1'])
  })

  test('a failed save keeps the renewed token in memory: this try goes on, the next renewal starts from it and saves', async () => {
    const r = rig()
    r.dies.add(r.files.token)
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
    expect(read(r.files.token)).toMatchObject({ refreshToken: 'xoxe-1-FIRST' })
    expect(r.on.tokenHealth()).toEqual({ renewedAt: r.now(), refused: false })
    expect(r.logs.join('')).toContain('saving the renewed Slack configuration token failed')
    expect(r.logs.join('')).not.toMatch(/xox|FIRST|NEXT|ACCESS/)
    r.on.heardLive(APP)
    r.dies.clear()
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(r.slack.of('tooling.tokens.rotate').at(-1)!.fields.refresh_token).toBe('xoxe-1-NEXT1')
    expect(read(r.files.token)).toMatchObject({ refreshToken: 'xoxe-1-NEXT2' })
  })

  test('a token handed over after a failed save stands over the one in memory', async () => {
    const r = rig()
    r.dies.add(r.files.token)
    await off(r)
    r.dies.clear()
    r.on.heardLive(APP)
    r.write(r.files.token, JSON.stringify({ refreshToken: 'xoxe-1-THEIRS', renewedAt: 5 }), 0o600)
    await off(r)
    expect(r.slack.of('tooling.tokens.rotate').at(-1)!.fields.refresh_token).toBe('xoxe-1-THEIRS')
  })

  test('lost when the daemon restarts before a save works: the next try is refused, says so, and asks Slack no more', async () => {
    const r = rig()
    r.dies.add(r.files.token)
    await off(r)
    r.on.heardLive(APP)
    r.dies.clear()
    r.restart()
    expect(await off(r)).toEqual({ did: 'token-refused' })
    expect(r.on.tokenHealth()).toMatchObject({ refused: true })
    expect(readFileSync(r.files.token, 'utf8')).not.toContain('xoxe')
    const asked = r.slack.calls.length
    expect(await off(r)).toEqual({ did: 'token-refused' })
    expect(r.slack.calls).toHaveLength(asked)
  })

  test('no answer before the update is tried again at the next pass, and said at the last', async () => {
    for (const method of ['tooling.tokens.rotate', 'apps.manifest.export']) {
      const r = rig()
      r.slack.fail[method] = 'ratelimited'
      expect(await off(r)).toEqual({ did: 'waiting' })
      expect(r.on.waiting(APP)).toBe(false)
      expect(await off(r, { lastChance: true })).toEqual({ did: 'failed', why: `Slack answered "ratelimited" to ${method}` })
      delete r.slack.fail[method]
      expect(await off(r)).toEqual({ did: 'waiting' })
      expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
    }
  })

  test('a refusal that is not about the token keeps it; a file edited into nonsense is a token that does not work', async () => {
    const r = rig()
    for (const error of ['accesslimited', 'invalid_auth']) {
      r.slack.fail['tooling.tokens.rotate'] = error
      expect(await off(r)).toEqual({ did: 'waiting' })
      expect(read(r.files.token)).toMatchObject({ refreshToken: 'xoxe-1-FIRST' })
    }
    for (const nonsense of ['xoxe-1-PASTED', '"xoxe-1-PASTED"', '{}', 'null', '[]', '{"refreshToken":7,"renewedAt":1}', '{"refreshToken":"xoxe-1-PASTED"}']) {
      writeFileSync(r.files.token, nonsense)
      expect(r.on.tokenHealth()).toEqual({ refused: true, renewedAt: expect.any(Number) })
    }
    expect(await off(r)).toEqual({ did: 'token-refused' })
  })

  test('two apps off at once are done one after the other, each with its own access token', async () => {
    const r = rig()
    await Promise.all([off(r), off(r, { appId: 'A0OTHER' })])
    expect(r.slack.calls.map(c => `${c.method.split('.').at(-1)} ${c.fields.app_id ?? ''} ${c.bearer?.split('-').at(-1) ?? ''}`)).toEqual([
      'rotate  ', `export ${APP} ACCESS1`, `update ${APP} ACCESS1`, 'rotate  ', 'export A0OTHER ACCESS2', 'update A0OTHER ACCESS2',
    ])
    expect(Object.keys(read(r.files.record)).sort()).toEqual([APP, 'A0OTHER'])
  })

  for (const answer of [undefined, 'invalid_refresh_token']) test(`a new one handed over during a renewal stands (${answer ?? 'renewed'})`, async () => {
    const r = rig()
    r.slack.fail['tooling.tokens.rotate'] = answer
    const theirs = { refreshToken: 'xoxe-1-THEIRS', renewedAt: 5 }
    r.slack.during = m => { if (m === 'tooling.tokens.rotate') r.write(r.files.token, JSON.stringify(theirs), 0o600) }
    expect(await off(r)).toEqual({ did: 'waiting' })
    expect(read(r.files.token)).toEqual(theirs)
  })

  test('deleted during a renewal, it stays deleted and nothing is sent', async () => {
    const r = rig()
    r.slack.during = m => { if (m === 'tooling.tokens.rotate') rmSync(r.files.token) }
    expect(await off(r)).toEqual({ did: 'not-set-up' })
    expect(existsSync(r.files.token)).toBe(false)
    expect(r.slack.of('apps.manifest.export')).toEqual([])
  })

  test('is in no log and no reason, whatever fails', async () => {
    for (const method of ['tooling.tokens.rotate', 'apps.manifest.export', 'apps.manifest.update']) for (const fail of ['hang', 'bad xoxe-1-FIRST xoxe.xoxp-1-ACCESS1']) {
      const r = rig()
      r.slack.fail[method] = fail
      const did = await off(r, { lastChance: true })
      expect(r.logs.length).toBeGreaterThan(0)
      expect(JSON.stringify(did) + r.logs.join('')).not.toMatch(/xox|FIRST|NEXT|ACCESS/)
    }
  })
})

describe('as the daemon makes it', () => {
  test('its files are in the state folder, readable by the user only, in folders it makes', async () => {
    const r = rig()
    const on = autoEnableIn(r.dir, atomicWriteFileSync, l => r.logs.push(l), r.slack.fetch)
    expect(await on.shutoff({ appId: APP, connections: 1, missedAt: nowMs(), lastChance: false, stillOff: () => true })).toEqual({ did: 'waiting' })
    for (const f of [configTokenPath(r.dir), r.files.record, r.files.manifest(APP)]) expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(r.files.manifest(APP))).mode & 0o777).toBe(0o700)
    expect(on.waiting(APP)).toBe(true)
  })

  test('a failure of its own that names a token is said without it', async () => {
    const r = rig()
    const on = autoEnableIn(r.dir, f => { throw new Error(`cannot write ${f} xoxe-1-SECRET`) }, l => r.logs.push(l), r.slack.fetch)
    const did = await on.shutoff({ appId: APP, connections: 1, missedAt: nowMs(), lastChance: false, stillOff: () => true })
    expect(did).toMatchObject({ did: 'failed', why: expect.stringContaining('cannot write') })
    expect(JSON.stringify(did) + r.logs.join('')).not.toContain('SECRET')
  })
})

describe('a call to Slack', () => {
  test('gives up after a while', async () => {
    let signal: AbortSignal | null | undefined
    await callSlack(async (_u, init) => { signal = init.signal; return Response.json({ ok: true }) }, 'x', {})
    expect(signal).toBeInstanceOf(AbortSignal)
  })
  test('an HTTP error is no answer, whatever its body says', async () => {
    expect(await callSlack(async () => Response.json({ ok: true }, { status: 503 }), 'x', {})).toEqual({ ok: false, sure: false, error: 'Slack answered HTTP 503 to x' })
  })
})
