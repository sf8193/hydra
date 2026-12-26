// The web platform: a hydra that runs with no Discord or Slack.
import { describe, expect, jest, setSystemTime, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { normalizeAddress } from '../../config/load-people.js'
import { parsePlace } from '../../config/types.js'
import { isMessageId, newerMessage } from '../../shared/rolling-notes.js'
import { readTarget, spelledTo } from '../../shared/target-kind.js'
import { alertOperator } from '../../cli/boot-refusal-alert.js'
import { defaultPlatform, statePlatform } from '../../cli/helpers.js'
import { anotherDaemonRuns } from '../../cli/lifecycle.js'
import { loadHydraConfig } from '../../config/load.js'
import { systemEnv } from '../../infra/load-env.js'
import { networkUp } from '../../cli/watchdog-tick.js'
import { WebGateway } from '../web.js'

const temp = () => mkdtempSync(join(tmpdir(), 'web-platform-'))
const root = join(import.meta.dir, '..', '..')

/** infra/config.ts loaded in a child with no chat token in its environment. */
const boot = (platform: string) => {
  const dir = temp()
  try {
    const env: Record<string, string | undefined> = { ...process.env, HYDRA_STATE_DIR: dir, CHAT_PLATFORM: platform }
    for (const k of ['DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN']) delete env[k]
    const p = Bun.spawnSync(['bun', '-e', "const c = await import('./infra/config.ts'); console.log('gateway=' + c.gateway.platform); process.exit(0)"], { cwd: root, env: env as Record<string, string>, timeout: 30_000 })
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe('boot', () => {
  test('web needs no token', () => expect(boot('web')).toMatchObject({ code: 0, out: 'gateway=web\n' }), 30_000)
  test.each([
    ['discord', 'daemon: DISCORD_BOT_TOKEN required for discord platform'],
    ['slack', 'daemon: SLACK_BOT_TOKEN and SLACK_APP_TOKEN required for slack platform'],
  ])('%s without its tokens still exits 1 with the same words', (platform, says) => {
    const r = boot(platform)
    expect(r.code).toBe(1)
    expect(r.err).toContain(`${says}\n  set in `)
  }, 30_000)
})

test('[gateways.web] takes the off switch', () => {
  const dir = temp()
  const r = loadHydraConfig('operator = "sam"\n[people.sam]\naddresses = ["web:sam"]\n[gateways.web]\noff = true\n', systemEnv([], dir, 'web'))
  expect(r).toMatchObject({ ok: true, config: { gateSettings: { web: { off: true } } } })
  rmSync(dir, { recursive: true, force: true })
})

test('a web: place is refused, not read by another platform\'s rules', () => {
  expect(parsePlace('web:#general')).toEqual({ ok: false, error: '"web:#general" is not a place: the web app has no places yet' })
})

test('a web address is lowercase letters, digits and dashes', () => {
  expect(normalizeAddress('web:sam-1')).toBe('web:sam-1')
  expect(normalizeAddress('web:Sam')).toBeUndefined()
})

describe('the gateway', () => {
  test('beats on a timer until stopped', async () => {
    const dir = temp()
    const file = join(dir, 'daemon.alive')
    const gateway = new WebGateway(file)
    jest.useFakeTimers()
    try {
      await gateway.start()
      expect(existsSync(file)).toBe(true)
      rmSync(file)
      jest.advanceTimersByTime(60_000)
      expect(existsSync(file)).toBe(true)
      await gateway.stop()
      expect(gateway.isConnected()).toBe(false)
      rmSync(file)
      jest.advanceTimersByTime(60_000)
      expect(existsSync(file)).toBe(false)
    } finally {
      jest.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('shared code reads its thread ids as threads, not specialist names', async () => {
    const { id } = await new WebGateway('/unused').createThread()
    expect(readTarget(spelledTo(id), () => false)).toEqual({ ok: true, ref: { kind: 'thread', threadId: id } })
  })

  test('message ids are digits that grow', async () => {
    const gateway = new WebGateway('/unused')
    const [first, second] = [await gateway.send('c', 'one'), await gateway.send('c', 'two')]
    expect(isMessageId(first.id)).toBe(true)
    expect(newerMessage(second.id, first.id)).toBe(true)
    // After a restart too.
    setSystemTime(new Date(Date.now() + 1000))
    try {
      expect(newerMessage((await new WebGateway('/unused').send('c', 'three')).id, second.id)).toBe(true)
    } finally {
      setSystemTime()
    }
  })

  test('the operator\'s DM keeps its id across restarts, and it and its threads are the operator\'s', async () => {
    const make = () => Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
    const dm = await make().openDMChannel('sam')
    const second = Object.assign(new WebGateway('/unused'), { operators: () => ['sam', 'sam-2'] })
    expect(await second.fetchChannel(await second.openDMChannel('sam-2'))).toMatchObject({ isThread: false, recipientId: 'sam-2' })
    const gateway = make()
    expect(await gateway.openDMChannel('sam')).toBe(dm)
    expect(await gateway.threadExists(dm)).toBe(true)
    expect(await gateway.fetchChannel(dm)).toMatchObject({ isDM: true, isThread: false, recipientId: 'sam' })
    const { id } = await gateway.createThread()
    expect(await gateway.fetchChannel(id)).toMatchObject({ isDM: true, isThread: true, parentId: dm, recipientId: 'sam' })
    expect(gateway.isThreadId('123456789012345678')).toBe(false)
    const renamed = Object.assign(new WebGateway('/unused'), { operators: () => ['sam-1'] })
    expect(await renamed.fetchChannel(dm)).toMatchObject({ isThread: false, parentId: null, recipientId: '' })
    expect(await new WebGateway('/unused').fetchChannel(id)).toMatchObject({ isThread: true, parentId: null })
  })
})

describe('the command line', () => {
  test('a lone web state dir is the platform of a command given none', () => {
    const channels = temp()
    mkdirSync(join(channels, 'web'))
    expect(defaultPlatform(undefined, channels)).toBe('web')
    rmSync(channels, { recursive: true, force: true })
  })

  test('a state dir called web is web\'s', () => expect(statePlatform('/x/web')).toBe('web'))

  test('down sees another platform\'s daemon, not its own', () => {
    expect(anotherDaemonRuns('discord', s => s === 'web-daemon')).toBe(true)
    expect(anotherDaemonRuns('web', s => s === 'web-daemon')).toBe(false)
  })

  test('the network is never why a web daemon is silent', () => {
    const before = process.env.HTTPS_PROXY
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1'
    try {
      expect(networkUp('web')).toBe(true)
      expect(networkUp('discord')).toBe(false)
    } finally {
      if (before === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = before
    }
  })

  test('a web boot refusal is posted nowhere', async () => {
    const dir = temp()
    writeFileSync(join(dir, 'access.json'), '{"allowFrom":["sam"]}')
    expect(await alertOperator(dir, 'web', 'x')).toBe('the web app has nowhere outside itself to post')
    rmSync(dir, { recursive: true, force: true })
  })
})
