import { describe, test, expect, afterEach, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { ConversationTable } from '../watch.js'
import { placesOf } from '../places.js'
import { type SlackReactionEvent } from '../conversation-types.js'
import { alsoHeard, hydra as load, hydra, oneListener, view, BASE } from './slack-config.js'
import { EMPTY_CONFIG } from '../../../config/load.js'
import { mustParsePlace, type HydraConfig } from '../../../config/types.js'
import { outcomeUnknown } from '../outcome.js'
import { explainSlackError, type ConnectionNotices } from '../../../shared/slack-client.js'
import { SlackListener, DM_LIST_BACKOFF_MS, postPayload, DOWN_ALERT_AFTER_MS, CATCH_UP_STALE_AFTER_MS, READ_MAX_PAGES, type SlackAppLike, type RawEvent } from '../listener.js'
import { implicitScopeOptions, scopesNeeded } from '../scopes.js'
import { readReplies, type SlackApi, type RawMessage } from '../catchup.js'
import type { ToldScopes } from '../told-scopes.js'
import { STALE_THRESHOLD_MS, START_TIMEOUT_MS, type SocketEmitter, type SocketSupervisor } from '../../../infra/socket-supervisor.js'
import { createResumeDetector, type LastSleep } from '../../../shared/resume.js'
import { slackHealthLines } from '../../../cli/slack-health.js'
import { route } from '../../../routing/route.js'
import { LANDED } from './outcomes.js'
import { UNSURE_COUNT } from '../../../shared/constants.js'
import { EVENTS_OFF_AFTER_PASSES, type MissedPasses } from '../missed-passes.js'
import type { AutoEnable } from '../auto-enable-events.js'
import { noToken, rig as autoEnableRig } from './fake-slack-config.js'

const BOT = 'UBOT'
const CH = 'C0FOOD'
const TOML = oneListener(CH)
const mention = `<@${BOT}> a cart please`
const TOKENS = { app: 'xapp-SECRET-APP', bot: 'xoxb-SECRET-BOT' }

class FakeClient implements SocketEmitter {
  private h = new Map<string, (() => void)[]>()
  on(e: string, fn: () => void) { this.h.set(e, [...(this.h.get(e) ?? []), fn]); return this }
  emit(e: string) { for (const fn of this.h.get(e) ?? []) fn() }
}

const dirs: string[] = []
const listeners: SlackListener[] = []
afterEach(() => { for (const l of listeners.splice(0)) l.stop(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

type Lister = { channel: string; user?: string }[] | Error | (() => Promise<{ channel: string; user?: string }[]>)
const lister = (name: string, calls: string[], l: Lister | undefined) => l && (async () => { calls.push(name); if (l instanceof Error) throw l; return typeof l === 'function' ? l() : l })
function setup(over: { tokens?: { app?: string; bot?: string }; toml?: string | null; failStart?: boolean; firstRetryBaseMs?: number; scopes?: string[]; historyError?: string; history?: RawMessage[]; threads?: Record<string, RawMessage[]>; duringStart?: (deliverLive: (e: RawEvent) => void) => void; channels?: { id: string; name: string }[]; channelsError?: string; told?: ToldScopes; otherParties?: Lister; dms?: Lister; operatorId?: string; repliesPage?: number; upload?: boolean; afterCatchUp?: () => Promise<void>; alert?: (text: string) => Promise<boolean>; autoEnable?: AutoEnable; at?: number } = {}) {
  const toml = over.toml === undefined ? TOML : over.toml
  const h: HydraConfig = toml === null ? EMPTY_CONFIG : load(toml)
  const dir = mkdtempSync(join(tmpdir(), 'slack-listener-'))
  dirs.push(dir)
  let now = over.at ?? 1_793_000_000_000
  const sent: string[] = []
  const logs: string[] = []
  const alerts: string[] = []
  const apps: { handler: (e: RawEvent) => void; wire: (e: RawEvent) => void; react: (e: SlackReactionEvent) => void; client: FakeClient; slack: ConnectionNotices; stopped: boolean; started: number; apiCalls: string[] }[] = []
  const state = { failStart: !!over.failStart, startGate: undefined as Promise<void> | undefined, historyGate: undefined as Promise<void> | undefined, historyError: over.historyError as string | undefined, history: over.history ?? [], threads: over.threads ?? {}, nameLookups: [] as string[], duringHistory: undefined as (() => void) | undefined, network: true, lastSleep: null as Awaited<ReturnType<LastSleep>> }
  const resumes = createResumeDetector({ now: () => now, lastSleep: async () => state.lastSleep, log: l => logs.push(l) })
  // Before it has connected, the watcher sees the same file through a stand-in view, so setup can lay down a cursor.
  let listener: SlackListener | undefined
  const before = toml === null ? null : view(toml, { names: Object.fromEntries((over.channels ?? []).map(c => [c.id, c.name])) })
  const watcher = new ConversationTable({
    now: () => now, file: join(dir, 'w.json'), filesDir: join(dir, 'files'), log: l => logs.push(l), config: () => listener?.view() ?? before,
    deliver: async (_s, msg) => { sent.push(msg); return LANDED },
  })
  // a cursor so the boot pass reads something instead of starting from now
  watcher.handle({ channel: CH, ts: '1000.000001', user: 'UA', text: 'old chat' })
  listener = new SlackListener({
    watcher,
    hydra: () => h,
    ...(over.told && { told: over.told }),
    autoEnable: over.autoEnable ?? noToken(),
    tokens: () => over.tokens ?? TOKENS,
    now: () => now,
    log: l => logs.push(l),
    alert: over.alert ?? (async t => { alerts.push(t); return true }),
    resumes,
    fetch: async () => ({ ok: state.network }),
    ...(over.firstRetryBaseMs !== undefined && { firstRetryBaseMs: over.firstRetryBaseMs }),
    ...(over.afterCatchUp && { afterCatchUp: over.afterCatchUp }),
    createApp: tokens => {
      expect(tokens).toEqual(TOKENS)
      const rec = { handler: (_: RawEvent) => {}, wire: (_: RawEvent) => {}, react: (_: SlackReactionEvent) => {}, client: new FakeClient(), slack: { counted() {}, closing() {} } as ConnectionNotices, stopped: false, started: 0, apiCalls: [] as string[] }
      apps.push(rec)
      const api: SlackApi = {
        async history(a) { rec.apiCalls.push(`history:${a.oldest}`); state.duringHistory?.(); if (state.historyError) throw new Error(state.historyError); const messages = state.history.filter(m => parseFloat(m.ts!) > parseFloat(a.oldest)); await state.historyGate; return { messages } },
        ...(over.otherParties && { otherParties: lister('otherParties', rec.apiCalls, over.otherParties) }),
        ...(over.dms && { dms: lister('dms', rec.apiCalls, over.dms) }),
        async replies(a) {
          rec.apiCalls.push(`replies:${a.ts}${a.botOnly ? ':botOnly' : ''}${a.cursor ? `@${a.cursor}` : ''}`)
          const all = (state.threads[`${a.channel}:${a.ts}`] ?? []).filter(m => a.inclusive ? parseFloat(m.ts!) >= parseFloat(a.oldest) : parseFloat(m.ts!) > parseFloat(a.oldest))
          if (!over.repliesPage) return { messages: all }
          // Paged as Slack pages a thread: oldest first, each later page led by the thread's first message again.
          const start = Number(a.cursor ?? 0), end = start + over.repliesPage
          const body = all.slice(start, end)
          return { messages: start > 0 ? [all[0], ...body] : body, ...(end < all.length && { next: String(end) }) }
        },
      }
      return {
        onMessage: h => { rec.handler = h },
        onWire: h => { rec.wire = e => h(e, 'bot') },
        onReaction: h => { rec.react = h },
        onRename: () => {},
        onConnectionNotices: to => { rec.slack = to },
        channels: async () => { if (over.channelsError) throw new Error(over.channelsError); return over.channels ?? [] },
        start: async () => { rec.started++; await state.startGate; if (state.failStart) throw new Error('invalid_auth'); rec.client.emit('connecting'); over.duringStart?.(rec.handler); rec.client.emit('connected') },
        stop: async () => { rec.stopped = true },
        emitter: () => rec.client,
        authTest: async () => ({ botId: 'BBOT', userId: BOT, url: 'https://x.slack.com/', ...(over.scopes && { scopes: over.scopes }) }),
        userName: async id => { state.nameLookups.push(id); return id === 'UB' ? 'Bea B' : undefined },
        react: async (c, ts, name) => { rec.apiCalls.push(`react:${c}:${ts}:${name}`) },
        edit: async (c, ts, text, as) => { rec.apiCalls.push(`edit:${as}:${c}:${ts}:${text}`) },
        remove: async (c, ts, as) => { rec.apiCalls.push(`remove:${as}:${c}:${ts}`) },
        operatorUserId: async () => over.operatorId,
        post: async (c, thread, text, opts) => { rec.apiCalls.push(`post:${c}:${thread ?? '-'}:${text}${opts ? `:${JSON.stringify(opts)}` : ''}`); return '9999.000001' },
        download: async (url, dest) => { rec.apiCalls.push(`download:${url}`); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, 'bytes', { mode: 0o600 }) },
        ...(over.upload && { upload: async (c: string | undefined, thread: string | undefined, files: readonly { name: string }[]) => { rec.apiCalls.push(`upload:${c}:${thread ?? '-'}:${files.map(f => f.name)}`); return { uploaded: files.map(f => ({ name: f.name })), failed: [] } } }),
        api,
      } as SlackAppLike
    },
  })
  listeners.push(listener!)
  return {
    listener: listener!, watcher, sent, logs, alerts, apps, state, now: () => now, tick: (ms: number) => { now += ms },
    /** The machine sleeps `ms`; on wake the loop watch hands the gap to the detector, and the bus to the listener. */
    sleep: (ms: number) => {
      now += ms
      state.lastSleep = { sleptAt: now - ms, wokeAt: now }
      resumes.noteResume(ms, now, now - ms)
      listener!.onResume()
    },
  }
}
const message = (over: Partial<RawEvent>): RawEvent => ({ channel: CH, ts: '1100.000001', user: 'UB', text: mention, ...over })

describe('inbound reactions through the connection', () => {
  const ON = oneListener(CH, 'helper', '["role:anyone"]', `[places."slack:${CH}"]\nreactions = "all"\n`)
  const reaction = { channel: CH, itemTs: '1000.000001', reaction: 'white_check_mark', user: 'UB', eventTs: '1200.000001' }

  test('a reaction on a message of a conversation the connection holds is delivered once, even when Slack sends it twice', async () => {
    const t = setup({ toml: ON })
    await t.listener.start()
    t.apps[0].handler(message({ ts: '1000.000001' }))
    await t.watcher.flush()
    t.sent.length = 0
    t.apps[0].react(reaction)
    t.apps[0].react({ ...reaction, eventTs: '1200.000002' })
    await t.watcher.flush()
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0]).toContain('reacted :white_check_mark: to https://x.slack.com/archives/C0FOOD/p1000000001')
  })

  test('a reaction while the place has them off is not delivered', async () => {
    const t = setup({ toml: TOML })
    await t.listener.start()
    t.apps[0].handler(message({ ts: '1000.000001' }))
    await t.watcher.flush()
    t.sent.length = 0
    t.apps[0].react(reaction)
    await t.watcher.flush()
    expect(t.sent).toHaveLength(0)
  })

  test('the startup scope check asks for reactions:read only where a place has reactions on', () => {
    const asked = (toml: string) => scopesNeeded(hydra(toml)).some(n => n.any.includes('reactions:read'))
    expect(asked(ON)).toBe(true)
    expect(asked(TOML)).toBe(false)
  })
})

describe('diagnosing a refused token', () => {
  test('the scopes the token has are logged, and a token that can read no history is called out', async () => {
    const ok = setup({ scopes: ['channels:history', 'users:read', 'im:history', 'im:read', 'reactions:write', 'chat:write', 'files:write'] })
    await ok.listener.start()
    expect(ok.logs.join()).toContain('bot token scopes: channels:history, users:read, im:history, im:read, reactions:write, chat:write, files:write')
    expect(ok.logs.join()).not.toContain('WARN')
    const bad = setup({ scopes: ['chat:write', 'reactions:write'] })
    await bad.listener.start()
    expect(bad.logs.join()).toContain('bot token scopes: chat:write, reactions:write')
    expect(bad.logs.join()).toContain('WARN channels needs channels:history or groups:history, which the bot token lacks')
    expect(bad.logs.join()).toContain('WARN sender names needs users:read')
  })

  test('a live DM with a file: downloaded, delivered to the slack:app-dm:* listener, and acked', async () => {
    const t = setup({ toml: TOML + `[people.bea]\naddresses = ["slack:UB"]\nname = "Bea B"\nroles = ["owner"]\n[specialists.assistant]\nworkdir = "/w/a"\nreachable_by = ["role:owner"]\n[[rules]]\nplace = "slack:app-dm:*"\ntarget = "specialist:assistant"\n[places."slack:app-dm:*"]\nfiles = true\nack = "eyes"\n` })
    await t.listener.start()
    t.apps[0].handler({ channel: 'D0BEA0001', ts: '1793000001.000001', user: 'UB', text: 'see attached', channel_type: 'im',
      files: [{ id: 'F1', name: 'a.pdf', size: 3, url_private_download: 'https://files.slack.com/F1' }] } as RawEvent)
    await t.watcher.flush()
    await Bun.sleep(5)
    expect(t.sent.at(-1)).toContain('person="bea" roles="owner,people,anyone" operator=false address="slack:UB" name="Bea B"]')
    expect(t.apps[0].apiCalls).toContain('download:https://files.slack.com/F1')
    expect(t.apps[0].apiCalls).toContain('react:D0BEA0001:1793000001.000001:eyes')
  })

  test('a live message while the socket is opening does not move a cursor past the downtime gap', async () => {
    // cursor 1000 (from setup); a tag at 1050 while the daemon was down; live chat at 1100 arrives as the socket opens
    const t = setup({
      history: [{ ts: '1050.000001', user: 'UB', text: `${mention} (sent while down)` }, { ts: '1100.000001', user: 'UC', text: 'live chat' }],
      duringStart: live => live({ channel: CH, ts: '1100.000001', user: 'UC', text: 'live chat' }),
    })
    await t.listener.start()
    await t.watcher.flush()
    expect(t.sent.some(m => m.includes('sent while down'))).toBe(true)
    expect(t.watcher.channelCursor(CH)).toBe('1090.000001')
  })

  test('a channel no rule names, where the app was tagged before, is held and read from its cursor like a routed one', async () => {
    const ELSE = 'C0ELSE'
    const t = setup({
      history: [{ ts: '1050.000001', user: 'UB', text: mention }],
      duringStart: live => live({ channel: ELSE, ts: '1100.000001', user: 'UC', text: mention }),
    })
    t.watcher.handle({ channel: ELSE, ts: '1000.000001', user: 'UB', text: mention })
    await t.listener.start()
    await t.watcher.flush()
    // the tag at 1050, missed while down, is replayed even though a live tag at 1100 came in while the socket opened
    expect(t.watcher.stats().unrouted).toBe(3)
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('history:'))).toEqual(['history:1000.000001', 'history:1000.000001'])
  })

  test('startup names the scopes each enabled option needs, and warns for each one the token lacks', async () => {
    const t = setup({ toml: oneListener('#food', 'helper', '["role:anyone"]', `[places."slack:#food"]\nfiles = true\nack = "eyes"\n`), scopes: ['channels:history', 'users:read', 'im:history'] })
    await t.listener.start()
    const log = t.logs.join()
    expect(log).toContain('enabled options need: channels → channels:history or groups:history; channel names (slack:#name) → channels:read or groups:read; sender names → users:read; dms → im:history; catching up DMs opened while disconnected → im:read; files → files:read; ack and 🚫 reactions, and the react tool → reactions:write; replies → chat:write')
    expect(log).toContain('WARN files needs files:read')
    expect(log).toContain('WARN ack and 🚫 reactions, and the react tool needs reactions:write')
    expect(log).not.toContain('WARN dms')
  })

  test('each catch-up pass, the boot one first, starts the held-post check, and does not wait for it', async () => {
    let checks = 0
    let release: () => void = () => {}
    const t = setup({ afterCatchUp: () => { checks++; return new Promise<void>(r => { release = r }) } })
    await t.listener.start()        // the boot pass: start returns though its check has not finished
    expect(checks).toBe(1)
    await t.listener.runCatchUp(true, 'periodic')
    expect(checks).toBe(2)
    release()
  })

  test('a refusal a retry cannot fix is alerted once, at once, with what to do; a good pass re-arms it', async () => {
    const t = setup({ historyError: 'An API error occurred: missing_scope (the token needs groups:history and has chat:write)' })
    await t.listener.start()
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('An API error occurred: missing_scope (the token needs groups:history and has chat:write)')
    expect(t.alerts[0]).toContain('`bot_token_env` of hydra (`[slack.apps.default]`)')
    await t.listener.runCatchUp(true, 'retry')
    expect(t.alerts).toHaveLength(1) // not again for the same cause
    t.state.historyError = undefined
    await t.listener.runCatchUp(true, 'retry')
    expect(t.listener.health().catchUp).toMatchObject({ ok: true })
    t.state.historyError = 'not_in_channel'
    await t.listener.runCatchUp(true, 'retry')
    expect(t.alerts).toHaveLength(2)
    expect(t.alerts[1]).toContain('Invite the bot to the channel named above')
  })

  test("an error that is not permanent, such as a rate limit, raises no alert", async () => {
    const t = setup({ historyError: 'An API error occurred: ratelimited' })
    await t.listener.start()
    expect(t.alerts).toHaveLength(0)
  })

  test("Slack's missing_scope names the scope it needed and the ones the token has, and still reads as a refusal", () => {
    const sdkError = Object.assign(new Error('An API error occurred: missing_scope'), { data: { ok: false, error: 'missing_scope', needed: 'groups:history', provided: 'chat:write,reactions:write' } })
    expect(explainSlackError(sdkError).message).toBe('An API error occurred: missing_scope (the token needs groups:history and has chat:write,reactions:write)')
    // Still a refusal: a write it explains did not happen, and is never said to be "not confirmed".
    expect(outcomeUnknown(explainSlackError(sdkError).message)).toBe(false)
    const other = new Error('boom')
    expect(explainSlackError(other)).toBe(other)
    expect(explainSlackError('plain').message).toBe('plain')
    // invalid_blocks names the block that was wrong only in Slack's messages.
    const blocks = Object.assign(new Error('An API error occurred: invalid_blocks'), { data: { ok: false, error: 'invalid_blocks', response_metadata: { messages: ['[ERROR] invalid slack file [json-pointer:/blocks/1/slack_file.id/slack_file]'] } } })
    expect(explainSlackError(blocks).message).toBe('An API error occurred: invalid_blocks ([ERROR] invalid slack file [json-pointer:/blocks/1/slack_file.id/slack_file])')
  })
})

describe('starting', () => {
  test('without a declared app or a token it stays off and names what is missing, never a token', async () => {
    const noCfg = setup({ toml: null })
    expect(await noCfg.listener.start()).toBe(false)
    expect(noCfg.logs.join()).toContain('hydra.toml declares no Slack app: add `[slack.apps.<id>]`')
    const noApp = setup({ tokens: { bot: TOKENS.bot } })
    expect(await noApp.listener.start()).toBe(false)
    expect(noApp.logs.join()).toContain('SLOPBOT_SLACK_APP_TOKEN is not set')
    const noBot = setup({ tokens: { app: TOKENS.app } })
    expect(await noBot.listener.start()).toBe(false)
    expect(noBot.logs.join()).toContain('SLOPBOT_SLACK_BOT_TOKEN is not set')
    expect(noBot.logs.join()).toContain('daemon: slack connector off (')   // the connector's name; "listener" names one app's connection, never the system
    expect(noBot.logs.join()).not.toMatch(/slack listener/i)
    for (const t of [noCfg, noApp, noBot]) { expect(t.logs.join()).not.toContain('SECRET'); expect(t.apps).toHaveLength(0) }
    expect(noCfg.listener.health().state).toBe('off')
  })

  test('connects, learns the bot id, reports up, and runs a deep catch-up at boot', async () => {
    const t = setup({
      history: [{ ts: '1050.000001', user: 'UB', text: mention }],
    })
    expect(await t.listener.start()).toBe(true)
    expect(t.apps).toHaveLength(1)
    expect(t.listener.health()).toMatchObject({ state: 'up', downMin: null, catchUp: { ok: true, accepted: 1 } })
    await t.watcher.flush()
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0]).toContain('name="Bea B"]') // the name resolver was installed
    expect(t.apps[0].apiCalls[0]).toBe('history:1000.000001')
  })

  test('a failed first connection does not throw: it reports down and keeps the supervisor trying', async () => {
    const t = setup({ failStart: true })
    expect(await t.listener.start()).toBe(true)
    expect(t.logs.join()).toContain('first connection failed')
    expect(['connecting', 'down']).toContain(t.listener.health().state)
    expect(t.logs.join()).not.toContain('SECRET')
  })

  test('a first connection that never came up is retried until it connects, then catches up', async () => {
    const t = setup({ failStart: true, firstRetryBaseMs: 5, history: [{ ts: '1050.000001', user: 'UB', text: mention }] })
    await t.listener.start()
    expect(t.apps[0].started).toBe(1)
    t.state.failStart = false
    const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 10)) }
    await until(() => t.listener.health().state === 'up' && t.listener.health().catchUp !== null)
    expect(t.listener.health()).toMatchObject({ state: 'up', catchUp: { ok: true, accepted: 1 } })
    expect(t.apps.length).toBeGreaterThan(1)
  })

  describe('the boot catch-up runs once, whichever try makes the first connection', () => {
    const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5) }
    const passes = (t: ReturnType<typeof setup>) => t.logs.flatMap(l => /catch-up \((\w+)/.exec(l)?.[1] ?? [])
    const supervisor = (t: ReturnType<typeof setup>) => (t.listener as unknown as { sup: SocketSupervisor }).sup
    /** The first try fails with its socket down, then a message is posted that no live stream delivers. */
    const failedFirst = async (firstRetryBaseMs: number) => {
      const t = setup({ failStart: true, firstRetryBaseMs })
      await t.listener.start()
      expect(passes(t)).toEqual([])
      t.apps[0].client.emit('close')
      t.state.history = [{ ts: '1050.000001', user: 'UB', text: mention }]
      t.state.failStart = false
      return t
    }
    /** The first try hangs past START_TIMEOUT_MS, so it is given up on, and then connects when `open` is called. */
    const slowFirst = async () => {
      const t = setup({ firstRetryBaseMs: 60_000 })
      let open!: () => void
      t.state.startGate = new Promise<void>(resolve => { open = resolve })
      const real = globalThis.setTimeout
      const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === START_TIMEOUT_MS ? 5 : ms)) as typeof setTimeout)
      try { await t.listener.start() } finally { timers.mockRestore() }
      expect(t.logs.join()).toContain('first connection failed, will keep trying: start() timed out')
      expect(passes(t)).toEqual([])
      return { t, open }
    }
    const bootOnly = async (t: ReturnType<typeof setup>) => {
      await until(() => passes(t).length > 0)
      await Bun.sleep(50)   // long enough for a second pass, had one been asked for
      expect(passes(t)).toEqual(['boot'])
      await t.watcher.flush()
      expect(t.sent).toHaveLength(1)
      expect(t.sent[0]).toContain('name="Bea B"]')
    }

    test('the supervisor connects before the retry timer fires', async () => {
      const t = await failedFirst(40)
      t.tick(STALE_THRESHOLD_MS + 1)
      await supervisor(t).tick()
      expect(t.listener.health().state).toBe('up')
      await bootOnly(t)   // outlives the retry timer, which finds the app connected
      expect(t.apps).toHaveLength(2)
    })

    test('the retry timer connects before the supervisor looks', async () => {
      const t = await failedFirst(5)
      await bootOnly(t)
      t.tick(STALE_THRESHOLD_MS + 1)
      await supervisor(t).tick()
      expect(t.apps).toHaveLength(2)
      expect(passes(t)).toEqual(['boot'])
    })

    test('both try at once: the retry timer fires while the supervisor is connecting', async () => {
      const t = await failedFirst(5)
      let open!: () => void
      t.state.startGate = new Promise<void>(resolve => { open = resolve })
      t.tick(STALE_THRESHOLD_MS + 1)
      const ticking = supervisor(t).tick()
      await Bun.sleep(40)   // the timer has fired, more than once
      expect(passes(t)).toEqual([])
      open()
      await ticking
      await bootOnly(t)
      expect(t.apps).toHaveLength(2)
    })

    test('a wake from sleep makes the first connection', async () => {
      const t = await failedFirst(60_000)
      t.sleep(60 * 60_000)
      await bootOnly(t)
    })

    test('a wake from sleep replaces a first try that is still opening', async () => {
      const t = setup({ firstRetryBaseMs: 60_000, history: [{ ts: '1050.000001', user: 'UB', text: mention }] })
      t.state.startGate = new Promise<void>(() => {})   // never opens
      const real = globalThis.setTimeout
      const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === START_TIMEOUT_MS ? 40 : ms)) as typeof setTimeout)
      try {
        const starting = t.listener.start()
        await until(() => t.apps[0]?.started === 1)
        t.state.startGate = undefined
        expect(t.logs.join()).not.toContain('first connection failed')   // the wake comes first
        t.sleep(60 * 60_000)
        await starting
      } finally { timers.mockRestore() }
      await bootOnly(t)
      expect(t.apps).toHaveLength(2)
    })

    test('a pass already running when it connects is followed by one more', async () => {
      const t = await failedFirst(60_000)
      t.state.history = []
      t.tick(STALE_THRESHOLD_MS + 1)
      let connecting: Promise<void> | undefined
      t.state.duringHistory = () => { t.state.duringHistory = undefined; connecting = supervisor(t).tick() }
      let release!: () => void
      t.state.historyGate = new Promise<void>(resolve => { release = resolve })
      const running = t.listener.runCatchUp(true, 'periodic')
      await until(() => connecting !== undefined)
      await connecting
      t.state.history = [{ ts: '1050.000001', user: 'UB', text: mention }]   // after the running pass's read was asked for
      release()
      await running
      await until(() => passes(t).length > 1)
      await Bun.sleep(20)
      expect(passes(t)).toEqual(['periodic', 'queued'])
      await t.watcher.flush()
      expect(t.sent).toHaveLength(1)
    })

    test('the first try connects after it was given up on', async () => {
      const { t, open } = await slowFirst()
      t.state.history = [{ ts: '1050.000001', user: 'UB', text: mention }]
      open()
      await bootOnly(t)
      expect(t.apps).toHaveLength(1)
    })

    test('the first try connects', async () => {
      const t = setup({ history: [{ ts: '1050.000001', user: 'UB', text: mention }] })
      await t.listener.start()
      await bootOnly(t)
    })

    test('a later drop is an ordinary reconnect', async () => {
      const t = await failedFirst(5)
      await bootOnly(t)
      t.apps[1].client.emit('close')
      t.apps[1].client.emit('connected')
      await until(() => passes(t).length > 1)
      expect(passes(t)).toEqual(['boot', 'reconnected'])
    })

    test('what was posted before the first connection is not called lost by the live stream', async () => {
      const { t, open } = await slowFirst()
      await t.listener.runCatchUp(true, 'periodic')   // Slack's web API answers though the socket is down
      t.tick(5 * 60_000)
      const posted = `${Math.floor(t.now() / 1000)}.000001`
      t.tick(5 * 60_000)
      t.state.historyError = 'ratelimited'
      open()                                          // the boot pass cannot read, so the next one finds the message
      await until(() => passes(t).length > 1)
      t.state.historyError = undefined
      t.state.history = [{ ts: posted, user: 'UB', text: mention }]
      t.tick(5 * 60_000)
      const live = (t.listener as unknown as { missed: MissedPasses }).missed
      await t.listener.runCatchUp(true, 'periodic')
      expect(t.listener.health().catchUp).toMatchObject({ ok: true, accepted: 1 })
      expect(live.silent).toBe(0)
    })
  })

  test('the bot user id, bot id and workspace come from auth.test; channel names from conversations.list', async () => {
    const t = setup({ toml: oneListener('#food'), channels: [{ id: CH, name: 'food' }], history: [{ ts: '1050.000001', user: 'UB', text: mention }] })
    await t.listener.start()
    expect(t.listener.view()).toMatchObject({ botUserId: BOT, botId: 'BBOT', workspaceUrl: 'https://x.slack.com' })
    expect(t.listener.view()!.directory.idOf('food')).toBe(CH)
    await t.watcher.flush()
    expect(t.sent[0]).toContain('place="slack:#food"')
  })

  test('channel names that cannot be read are said once, naming the scopes and the places that hear nothing', async () => {
    const t = setup({ toml: oneListener('#food'), channelsError: 'An API error occurred: missing_scope (the token needs channels:read and has chat:write)' })
    await t.listener.start()
    await t.listener.runCatchUp(true, 'retry')
    const warns = t.logs.filter(l => l.includes("channel names can't be read"))
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('add channels:read and groups:read and reinstall the app, or name channels by id (slack:C…); slack:#food hears nothing until then')
  })
})

describe('posting', () => {
  test('a reply posts into the thread, or the top level; it waits for a connection', async () => {
    const t = setup()
    await expect(t.listener.post(CH, '1.000001', 'x')).rejects.toThrow('Slack is not connected')
    await t.listener.start()
    expect(await t.listener.post(CH, '1.000001', 'in the thread')).toBe('9999.000001')
    await t.listener.post('D0A', undefined, 'top level')
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('post:'))).toEqual([`post:${CH}:1.000001:in the thread`, 'post:D0A:-:top level'])
  })

  test("a reply's files go through the connection once it is up; a connection that cannot upload says so", async () => {
    const files = [{ path: '/x/a.pdf', name: 'a.pdf', size: 1 }]
    const t = setup({ upload: true })
    await expect(t.listener.upload(CH, '1.000001', files)).rejects.toThrow('Slack is not connected')
    await t.listener.start()
    expect(await t.listener.upload(CH, '1.000001', files)).toEqual({ uploaded: [{ name: 'a.pdf' }], failed: [] })
    expect(await t.listener.upload('D0A', undefined, files)).toEqual({ uploaded: [{ name: 'a.pdf' }], failed: [] })
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('upload:'))).toEqual([`upload:${CH}:1.000001:a.pdf`, 'upload:D0A:-:a.pdf'])
    const none = setup()
    await none.listener.start()
    await expect(none.listener.upload(CH, undefined, files)).rejects.toThrow('files are not posted through this Slack connection')
  })
})

describe('posting where link previews are off', () => {
  const off = (extra = '') => oneListener(CH) + `[places."slack:${CH}"]\nlink_previews = false\n${extra}`
  test('a post into a place with link_previews = false asks for no unfurl; a place without the option posts as before', async () => {
    const t = setup({ toml: off() })
    await t.listener.start()
    await t.listener.post(CH, '1.000001', 'see https://example.com')
    await t.listener.post('C0OTHER', undefined, 'elsewhere')
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('post:'))).toEqual([`post:${CH}:1.000001:see https://example.com:{"unfurl":false}`, 'post:C0OTHER:-:elsewhere'])
  })
  test('the place may be named by its channel name once the directory knows it', async () => {
    const t = setup({ toml: oneListener('#food') + '[places."slack:#food"]\nlink_previews = false\n', channels: [{ id: CH, name: 'food' }] })
    await t.listener.start()
    await t.listener.post(CH, undefined, 'x')
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('post:'))).toEqual([`post:${CH}:-:x:{"unfurl":false}`])
  })
  test('a connected app\'s post where link_previews = "single": one link posts as before, two ask for no unfurl', async () => {
    const t = setup({ toml: oneListener(CH) + `[places."slack:${CH}"]\nlink_previews = "single"\n` })
    await t.listener.start()
    await t.listener.post(CH, undefined, 'see https://example.com')
    await t.listener.post(CH, undefined, 'see https://example.com and <https://example.org|this>')
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('post:'))).toEqual([`post:${CH}:-:see https://example.com`, `post:${CH}:-:see https://example.com and <https://example.org|this>:{"unfurl":false}`])
  })
  test('the Slack arguments: unfurl_links and unfurl_media false with the option, and exactly today\'s arguments without it', () => {
    expect(postPayload('C1', '1.0', 'hi', { unfurl: false })).toEqual({ channel: 'C1', markdown_text: 'hi', thread_ts: '1.0', unfurl_links: false, unfurl_media: false })
    expect(postPayload('C1', undefined, 'hi')).toEqual({ channel: 'C1', markdown_text: 'hi' })
    // A keyed post's one message (post-once.ts): its blocks and metadata in place of the text, the unfurl rule as for any post.
    const message = { text: 'hi', blocks: [{ type: 'markdown' as const, text: 'hi' }], metadata: { event_type: 'hydra_idem', event_payload: { key: 'job-113:v2' } } }
    expect(postPayload('C1', '1.0', 'hi', { message, unfurl: false })).toEqual({ channel: 'C1', ...message, thread_ts: '1.0', unfurl_links: false, unfurl_media: false })
    expect(postPayload('C1', '1.0', 'hi', {})).toEqual({ channel: 'C1', markdown_text: 'hi', thread_ts: '1.0' })
    // A broadcast keyed post: reply_broadcast beside its thread_ts, the one place Slack takes it.
    expect(postPayload('C1', '1.0', 'hi', { message: { ...message, reply_broadcast: true } })).toEqual({ channel: 'C1', ...message, thread_ts: '1.0', reply_broadcast: true })
    // With no thread, broadcast is not sent: Slack takes reply_broadcast only beside a thread_ts.
    expect(postPayload('C1', undefined, 'hi', { message: { ...message, reply_broadcast: true } })).toEqual({ channel: 'C1', ...message })
  })
  test('a reply renders as markdown whatever it holds: a tag, a labelled link or a channel link is no exception, and past the cap it goes as classic text', () => {
    for (const t of ['<@U1> **now**', '<!here> | a | b |', '<#C1|dev> and <https://x.co|x>', '`<!DOCTYPE html>` **b**']) expect(postPayload('C1', undefined, t)).toEqual({ channel: 'C1', markdown_text: t })
    expect(postPayload('C1', undefined, 'x'.repeat(12001))).toEqual({ channel: 'C1', text: 'x'.repeat(12001) })
  })
})

describe('live events', () => {
  test('messages reach the watcher; one that throws is logged and does not stop the stream', async () => {
    const t = setup()
    await t.listener.start()
    t.apps[0].handler(message({ ts: '1200.000001' }))
    t.apps[0].handler({ ts: '1300.000001', channel: undefined, text: 'no channel' })
    t.apps[0].handler(null as unknown as RawEvent) // a malformed event must not throw out of the handler
    t.apps[0].handler(message({ ts: '1400.000001', user: 'UC', text: mention }))
    await t.watcher.flush()
    expect(t.sent).toHaveLength(2)
    expect(t.logs.join()).toContain('handling a message failed')
  })
})

describe('catch-up', () => {
  /** A message posted just now, on the test clock: inside any window that opened before this moment. `n` keeps two apart. */
  const stamp = (t: { now: () => number }, n: number) => `${Math.floor(t.now() / 1000) - 1}.${String(n).padStart(6, '0')}`
  test('every reconnect triggers a deep catch-up, however short the gap', async () => {
    const t = setup({ threads: { [`${CH}:1050.000001`]: [{ ts: '1060.000001', thread_ts: '1050.000001', user: 'UB', text: 'reply during the gap' }] } })
    await t.listener.start()
    t.apps[0].handler(message({ ts: '1050.000001' })) // a watched thread
    await t.watcher.flush()
    const before = t.apps[0].apiCalls.length
    t.apps[0].client.emit('connected') // the SDK reconnected on its own
    await Bun.sleep(20)
    expect(t.apps[0].apiCalls.length).toBeGreaterThan(before)
    expect(t.apps[0].apiCalls.some(c => c === 'replies:1050.000001')).toBe(true)
    await t.watcher.flush()
    expect(t.sent.some(s => s.includes('reply during the gap'))).toBe(true)
  })

  test('a quiet periodic pass raises no alarm; one that finds live-missed messages does, at most hourly', async () => {
    const t = setup()
    await t.listener.start()
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toHaveLength(0)
    t.tick(60_000)
    t.apps[0].handler(message({ ts: '1900.000001' })) // live events arrive, so the stream is split, not off
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }] // the live stream never delivered this
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('never delivered')
    t.state.history = [...t.state.history, { ts: stamp(t, 2), user: 'UB', text: mention }]
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toHaveLength(1) // rate limited
  })

  test('a periodic pass that finds only a message older than its window raises no alarm; one posted inside the window still does', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(10 * 60_000)
    // Older than the window that opened at the last complete pass (the way a read brings back a thread's root), though newer than the channel cursor (the live event's).
    t.state.history = [{ ts: '1950.000001', user: 'UB', text: mention }]
    t.apps[0].handler(message({ ts: '1900.000001' })) // live events arrive, so a miss would read as a split
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.logs.some(l => l.includes('catch-up (periodic, deep)') && l.includes('1 message(s)'))).toBe(true) // the pass did accept it
    expect(t.alerts).toHaveLength(0)
    t.tick(10 * 60_000)
    t.state.history = [...t.state.history, { ts: stamp(t, 1), user: 'UB', text: mention }]
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('found 1 message(s)')
  })

  /** A pass whose window opened at the boot pass finds one message posted `secondsBefore` seconds before that window opened. */
  const skewPass = async (secondsBefore: number) => {
    const t = setup()
    await t.listener.start()
    const opened = Math.floor(t.now() / 1000)
    t.tick(10 * 60_000)
    t.apps[0].handler(message({ ts: '1900.000001' }))
    t.state.history = [{ ts: `${opened - secondsBefore}.000001`, user: 'UB', text: mention }]
    await t.listener.runCatchUp(true, 'periodic')
    return t
  }
  test("the window opens a few seconds early, for the difference between Slack's clock and ours", async () => {
    const near = await skewPass(5)
    expect(near.alerts).toHaveLength(1)
    expect(near.logs.some(l => l.includes('1 message(s) the live stream had not delivered (1 posted since the last complete pass began)'))).toBe(true)
    const far = await skewPass(15)
    expect(far.alerts).toHaveLength(0)
    expect(far.logs.some(l => l.includes('1 message(s) the live stream had not delivered (0 posted since the last complete pass began)'))).toBe(true)
  })

  test('finding messages right after a reconnect is expected, not an alarm', async () => {
    const t = setup()
    await t.listener.start()
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }]
    t.apps[0].client.emit('connected')
    await Bun.sleep(20)
    await t.listener.runCatchUp(true, 'periodic') // the first periodic pass after a reconnect
    expect(t.alerts).toHaveLength(0)
  })

  test('a reconnect while a periodic pass runs is a gap in its window, not another process', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(60_000)
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }]
    t.state.duringHistory = () => { t.state.duringHistory = undefined; t.tick(1_000); t.apps[0].client.emit('connected'); t.tick(1_000) }
    await t.listener.runCatchUp(true, 'periodic') // the wake: the pass starts before the dead socket is replaced
    expect(t.alerts).toHaveLength(0)
    await Bun.sleep(20) // the reconnect's catch-up, queued behind it, closes the window
    expect(t.logs.some(l => l.includes('slack connector: catch-up (queued'))).toBe(true)
    t.tick(10 * 60_000)
    t.apps[0].handler(message({ ts: '2050.000001' }))
    t.state.history = [...t.state.history, { ts: stamp(t, 2), user: 'UB', text: mention }]
    await t.listener.runCatchUp(true, 'periodic') // no gap since that pass started
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('never delivered')
  })

  test('the pass that starts at a reconnect covers its gap: a message missed after it, with the socket up, alerts', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(60_000)
    t.apps[0].client.emit('reconnecting')
    t.tick(10_000)
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }] // posted during the gap
    t.apps[0].client.emit('connected') // the gap and the reconnect's catch-up start in the same moment
    await Bun.sleep(20)
    expect(t.logs.some(l => l.includes('slack connector: catch-up (reconnected') && l.includes('1 message(s)'))).toBe(true)
    t.tick(10 * 60_000)
    t.apps[0].handler(message({ ts: '2050.000001' }))
    t.state.history = [...t.state.history, { ts: stamp(t, 2), user: 'UB', text: mention }] // after that pass read, socket up
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('the connection stayed up since the previous complete pass began')
  })

  test('a socket closed mid-pass, before the SDK starts reconnecting, is down at pass end: no alert', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(60_000)
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }]
    t.state.duringHistory = () => { t.state.duringHistory = undefined; t.tick(1_000); t.apps[0].client.emit('close') }
    await t.listener.runCatchUp(true, 'periodic') // the ping monitor closed the dead socket mid-pass; reconnecting is 5s away
    expect(t.alerts).toHaveLength(0)
  })

  test('a socket down since before the window is down at pass end: no alert, though no gap lands in the window', async () => {
    const t = setup()
    await t.listener.start()
    t.apps[0].client.emit('close') // down before the last pass started, and never back
    t.tick(60_000)
    await t.listener.runCatchUp(true, 'periodic') // a pass completes while down: the window now starts after the drop
    t.tick(10 * 60_000)
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }]
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toHaveLength(0)
  })

  test('a resume during a pass is a gap in its window: no "another process?" alert, even with the socket never replaced', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(10 * 60_000)
    t.state.network = false // on wake the network is not back yet, so the supervisor cannot replace the socket
    t.state.history = [{ ts: stamp(t, 1), user: 'UB', text: mention }] // posted while the machine slept
    t.state.duringHistory = () => { t.state.duringHistory = undefined; t.sleep(99 * 60_000) } // the periodic pass overdue at wake runs first
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.apps).toHaveLength(1)
    expect(t.alerts).toHaveLength(0)
  })

  /** One periodic pass, ten minutes on, that finds a message the socket never delivered, posted two minutes before. */
  const missedPass = async (t: ReturnType<typeof setup>, n: number) => {
    t.tick(8 * 60_000)
    t.state.history = [...t.state.history, { ts: stamp(t, n), user: 'UB', text: mention }]
    t.tick(2 * 60_000)
    await t.listener.runCatchUp(true, 'periodic')
    await Bun.sleep(1) // what comes of it is said just after the pass
  }

  test(`live events off: ${EVENTS_OFF_AFTER_PASSES} held passes that find socket-missed messages, with nothing live, alert once; a live event clears it`, async () => {
    const t = setup()
    await t.listener.start()
    await t.listener.runCatchUp(true, 'periodic') // the first complete pass opens the window
    for (let n = 1; n < EVENTS_OFF_AFTER_PASSES; n++) await missedPass(t, n)
    expect(t.alerts).toHaveLength(0) // no "another process?" either: nothing arrived live, so the stream is not split
    expect(t.listener.health().eventsOff).toBe(false)
    await missedPass(t, EVENTS_OFF_AFTER_PASSES)
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain(`Slack has probably switched off live events for ${load(TOML).slackApps.default.displayName}:`)
    expect(t.alerts[0]).toContain('turn **Enable Events** back on (Socket Mode needs no Request URL)')
    expect(t.listener.health().eventsOff).toBe(true)
    for (let n = 1; n <= 3; n++) await missedPass(t, EVENTS_OFF_AFTER_PASSES + n)
    expect(t.alerts).toHaveLength(1) // once per episode
    t.tick(60_000)
    t.apps[0].react({ channel: CH, itemTs: '1000.000001', reaction: 'eyes', user: 'UB', eventTs: '4000.000001' }) // the operator turned events back on: any live event ends it
    expect(t.listener.health().eventsOff).toBe(false)
    expect(t.alerts).toHaveLength(2)
    expect(t.alerts[1]).toContain('Live events are arriving again')
    await missedPass(t, 2000) // what the stream missed while it was off: a gap filled, not "another process?"
    expect(t.alerts).toHaveLength(2)
    for (let n = 1; n < EVENTS_OFF_AFTER_PASSES; n++) await missedPass(t, 2000 + n)
    expect(t.alerts).toHaveLength(2) // the count starts again from the live event
  })

  /** The SDK's own reconnect, 15 s after the socket ended: closed by Slack, which says so first, or dropped. The new one is told Slack's count. */
  const reconnected = (t: ReturnType<typeof setup>, count: number, ended: 'by Slack' | 'dropped' = 'by Slack') => {
    const { client, slack } = t.apps.at(-1)!
    if (ended === 'by Slack') slack.closing()
    client.emit('close')
    t.tick(15_000)
    client.emit('connecting')
    client.emit('connected')
    slack.counted(count)
  }
  const extra = (t: ReturnType<typeof setup>) => t.alerts.filter(a => a.includes('and this daemon has one.**'))
  const HOUR = 60 * 60_000

  test('an extra connection: told once, at the first sure count above one, and again only after a count of one', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(HOUR)
    reconnected(t, 2)
    expect(t.listener.health().connectionCount).toEqual({ count: 2, ageMin: 0, sure: true })
    reconnected(t, 3)
    expect(t.alerts).toEqual([`⚠️ **Slack counts 2 connections to ${load(TOML).slackApps.default.displayName}, and this daemon has one.** Slack splits events between them, so some messages arrive up to 10 minutes late. Find the other hydra daemon or bot that uses this app's socket token, on this machine or another, and stop it.`])
    expect(t.logs.join('')).toContain(`Slack counts 3 connection(s) to ${load(TOML).slackApps.default.displayName} at ${new Date(t.now()).toISOString()}\n`)
    reconnected(t, 1)
    expect(extra(t)).toHaveLength(1)
    reconnected(t, 2)
    expect(extra(t)).toHaveLength(2)
  })

  test('a socket the network dropped may still be in Slack\'s count: however often it happens, two is not sure', async () => {
    const t = setup()
    await t.listener.start()
    for (let n = 0; n < 3; n++) { t.tick(2 * HOUR); reconnected(t, 2, 'dropped') }
    reconnected(t, 2) // Slack closes the next one, minutes after a drop: the dropped one may still be counted
    expect(t.alerts).toHaveLength(0)
    expect(t.logs.filter(l => l.includes(UNSURE_COUNT))).toHaveLength(4)
    expect(t.listener.health().connectionCount).toEqual({ count: 2, ageMin: 0, sure: false })
    t.tick(HOUR)
    reconnected(t, 2)
    expect(extra(t)).toHaveLength(1)
  })

  test('right after a start, or when hydra replaces the socket, a count of two is not sure', async () => {
    const t = setup()
    await t.listener.start()
    t.apps[0].slack.counted(2) // the daemon this one replaced has only now gone
    for (let n = 0; n < 4; n++) {
      t.tick(HOUR)
      t.listener.onResume() // hydra opens the new socket at once; the old one's close comes after it
      await Bun.sleep(5)
      t.apps.at(-1)!.slack.counted(2)
      t.apps.at(-2)!.client.emit('close')
    }
    expect(t.apps).toHaveLength(5)
    expect(extra(t)).toHaveLength(0)
  })

  test('a socket of hydra\'s own that ended before it was told a count is still its own', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(HOUR)
    t.apps[0].slack.closing()
    t.apps[0].client.emit('close')
    t.tick(15_000)
    t.apps[0].client.emit('connecting')
    t.apps[0].client.emit('close') // no hello
    t.tick(15_000)
    t.apps[0].client.emit('connecting')
    t.apps[0].slack.counted(2)
    expect(t.alerts).toHaveLength(0)
  })

  test('an extra connection already told is not told again by the next daemon', async () => {
    const kept = new Map<string, string>()
    const told: ToldScopes = { get: a => kept.get(a), set: (a, k) => { if (k === null) kept.delete(a); else kept.set(a, k) } }
    const run = async () => { const t = setup({ told }); await t.listener.start(); t.tick(HOUR); reconnected(t, 2); return extra(t).length }
    expect([await run(), await run()]).toEqual([1, 0])
  })

  describe('an extra connection is told only once its alert is posted', () => {
    /** Posts that wait to be answered: `answer` settles the oldest with whether it was posted. */
    const held = () => {
      const kept = new Map<string, string>()
      const told: ToldScopes = { get: a => kept.get(a), set: (a, k) => { if (k === null) kept.delete(a); else kept.set(a, k) } }
      const waiting: ((posted: boolean) => void)[] = []
      const said: string[] = []
      const t = setup({ told, alert: text => { said.push(text); return new Promise(res => waiting.push(res)) } })
      return { t, kept, said, answer: async (posted: boolean) => { waiting.shift()!(posted); await Bun.sleep(0) } }
    }
    const started = async () => { const h = held(); await h.t.listener.start(); h.t.tick(HOUR); return h }

    test('marked once posted, not before', async () => {
      const h = await started()
      reconnected(h.t, 2)
      expect([h.said.length, h.kept.size]).toEqual([1, 0])
      await h.answer(true)
      expect([...h.kept]).toEqual([['default connections', '2']])
      reconnected(h.t, 2)
      expect(h.said).toHaveLength(1)
    })

    test('posted nowhere: no mark, and the next reading says it again', async () => {
      const h = await started()
      reconnected(h.t, 2)
      await h.answer(false)
      expect(h.kept.size).toBe(0)
      reconnected(h.t, 2)
      expect(h.said).toHaveLength(2)
      await h.answer(true)
      expect(h.kept.size).toBe(1)
    })

    test('two readings while the post is under way post once', async () => {
      const h = await started()
      reconnected(h.t, 2)
      reconnected(h.t, 3)
      expect(h.said).toHaveLength(1)
    })

    test('a count of one while the post is under way leaves no mark, and the next extra connection is told', async () => {
      const h = await started()
      reconnected(h.t, 2)
      reconnected(h.t, 1)
      await h.answer(true)
      expect(h.kept.size).toBe(0)
      reconnected(h.t, 2)
      expect(h.said).toHaveLength(2)
    })

    test('an older post that ends after a newer episode began does not mark it', async () => {
      const h = await started()
      reconnected(h.t, 2)
      reconnected(h.t, 1)
      reconnected(h.t, 3)
      await h.answer(true)
      expect(h.kept.size).toBe(0)
      await h.answer(true)
      expect([...h.kept]).toEqual([['default connections', '3']])
    })
  })

  test('the lost-message alert says what a sure count showed instead of guessing', async () => {
    const lost = async (count: number, ended?: 'dropped') => {
      const t = setup()
      await t.listener.start()
      t.tick(HOUR)
      reconnected(t, count, ended)
      await Bun.sleep(20)
      t.alerts.length = 0 // the extra-connection alert itself
      await t.listener.runCatchUp(true, 'periodic')
      t.tick(5 * 60_000)
      t.apps[0].react({ channel: CH, itemTs: '1000.000001', reaction: 'eyes', user: 'UB', eventTs: '4000.000001' }) // something did arrive live
      await missedPass(t, 1)
      expect(t.alerts).toHaveLength(1)
      return t.alerts[0]
    }
    expect(await lost(2, 'dropped')).toContain('Another process is probably connected')
    const two = await lost(2)
    expect(two).toContain('Slack counted 2 connections to this app 15 min ago, when this daemon last connected, and this daemon has one: stop the other one')
    expect(two).not.toContain('probably')
    const one = await lost(1)
    expect(one).toContain('Slack counted only this daemon\'s connection 15 min ago, when this daemon last connected, so an extra one is not the cause unless it came later.')
    expect(one).not.toContain('probably')
  })

  test('the nothing-live alert says what a sure count showed: with an extra connection, that comes first', async () => {
    const silent = async (count: number) => {
      const t = setup()
      await t.listener.start()
      t.tick(HOUR)
      reconnected(t, count)
      await Bun.sleep(20)
      t.alerts.length = 0
      await t.listener.runCatchUp(true, 'periodic')
      for (let n = 1; n <= EVENTS_OFF_AFTER_PASSES; n++) await missedPass(t, n)
      expect(t.alerts).toHaveLength(1)
      return t.alerts[0]
    }
    const one = await silent(1)
    expect(one).toContain('Slack has probably switched off live events')
    expect(one).toContain('Slack counted only this daemon\'s connection 30 min ago')
    expect(one).not.toContain('another process is probably')
    const two = await silent(2)
    expect(two).toContain('Nothing is arriving live for')
    expect(two).toContain('the other one may be taking every event, so stop it first')
    expect(two).not.toContain('auto-enable-events') // hydra would not act here, token or not
  })

  /** Slack switched the app's events off: three passes find what the socket never delivered. */
  const APP_ID = 'A0ACME'
  const NAME = load(TOML).slackApps.default.displayName
  const slackSwitchesOff = async (t: ReturnType<typeof setup>, from = 1) => {
    await t.listener.runCatchUp(true, 'periodic')
    for (let n = 0; n < EVENTS_OFF_AFTER_PASSES; n++) await missedPass(t, from + n)
    await Bun.sleep(5)
  }
  const armed = async (o: { token?: string | null } = {}) => {
    let clock = () => 0
    const r = autoEnableRig({ ...o, now: () => clock() })
    dirs.push(r.dir)
    const boot = async (at?: number) => {
      const t = setup({ autoEnable: r.restart(), ...(at !== undefined && { at }) })
      clock = t.now
      await t.listener.start()
      t.apps[0].slack.counted(1, APP_ID)
      return t
    }
    return { r, boot, t: await boot() }
  }
  const botsOwn = (ts: string): RawEvent => ({ channel: 'D0OP', channel_type: 'im', ts, user: BOT, bot_id: 'BBOT', text: 'hello' })

  test('auto-enable: hydra switches events back on without a word, and says so when a live event proves it', async () => {
    const { r, t } = await armed()
    await slackSwitchesOff(t)
    expect(r.slack.of('apps.manifest.update').map(c => c.fields.app_id)).toEqual([APP_ID])
    expect(t.alerts).toEqual([])
    expect(t.listener.health()).toMatchObject({ eventsOff: true, eventsSwitchedOn: true })
    t.apps[0].wire(botsOwn('4000.000001')) // the bot's own message is proof too
    expect(t.alerts).toEqual([`✅ **Live events are back on for ${NAME}.** Slack had probably switched them off. Hydra switched them back on, and a live event has just arrived.`])
    expect(t.listener.health()).toMatchObject({ eventsOff: false, eventsSwitchedOn: false })
    t.apps[0].wire(botsOwn('4000.000002'))
    expect(t.alerts).toHaveLength(1)
  })

  test('auto-enable: a message that only catch-up finds after the switch-on asks the operator, once', async () => {
    const { r, t } = await armed()
    await slackSwitchesOff(t)
    await missedPass(t, 50)
    await missedPass(t, 51)
    await Bun.sleep(5)
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain(`⚠️ **Live events are off for ${NAME}, and hydra couldn't turn them back on.**`)
    expect(t.alerts[0]).toContain(`https://api.slack.com/apps/${APP_ID}/event-subscriptions`)
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
    t.apps[0].handler(message({ ts: '4000.000001' }))
    expect(t.alerts.slice(1)).toEqual([`✅ Live events are arriving again for ${NAME}.`]) // the operator's doing, not hydra's
  })

  test('auto-enable: a reconnect after the switch-on proves nothing; the next pass with the socket up throughout does', async () => {
    const { t } = await armed()
    await slackSwitchesOff(t)
    t.tick(5 * 60_000)
    t.apps[0].client.emit('reconnecting')
    t.state.history = [...t.state.history, { ts: stamp(t, 60), user: 'UB', text: mention }]
    t.apps[0].client.emit('connected')
    await Bun.sleep(20)
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toEqual([])
    await missedPass(t, 61)
    await Bun.sleep(5)
    expect(t.alerts).toHaveLength(1)
  })

  for (const proof of ['a live event', 'one more missed message'] as const) test(`auto-enable: a restart between the switch-on and ${proof} still ends in one message`, async () => {
    const { r, t, boot } = await armed()
    await slackSwitchesOff(t)
    t.listener.stop()
    const next = await boot(t.now() + 60_000)
    if (proof === 'a live event') {
      next.apps[0].wire(botsOwn('4000.000001'))
      next.apps[0].wire(botsOwn('4000.000002'))
    } else {
      await next.listener.runCatchUp(true, 'periodic')
      await missedPass(next, 71)
      await Bun.sleep(5)
      expect(next.alerts).toHaveLength(1) // judged at once: the shutoff was already found before the restart
      for (let n = 2; n <= 5; n++) await missedPass(next, 70 + n)
      await Bun.sleep(5)
    }
    expect([...t.alerts, ...next.alerts]).toHaveLength(1)
    expect(next.alerts[0]).toContain(proof === 'a live event' ? 'back on for' : 'couldn\'t turn them back on')
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
  })

  test('auto-enable: Slack counting an extra connection gets the alert about it, and no switch-on', async () => {
    const { r, t } = await armed()
    t.apps[0].slack.closing()
    t.apps[0].client.emit('close')
    t.tick(20 * 60_000)
    t.apps[0].client.emit('connecting')
    t.apps[0].slack.counted(2, APP_ID)
    t.apps[0].client.emit('connected')
    await Bun.sleep(20)
    t.alerts.length = 0
    await slackSwitchesOff(t)
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('the other one may be taking every event, so stop it first')
    expect(r.slack.calls).toEqual([])
  })

  test('auto-enable: a call Slack will not take now is tried at the next passes, then handed over', async () => {
    const { r, t } = await armed()
    r.slack.fail['apps.manifest.export'] = 'ratelimited'
    await slackSwitchesOff(t)
    for (let n = 1; n < EVENTS_OFF_AFTER_PASSES; n++) await missedPass(t, 80 + n)
    await Bun.sleep(5)
    expect(t.alerts).toEqual([])
    await missedPass(t, 90)
    await Bun.sleep(5)
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('**Why:** Slack answered "ratelimited" to apps.manifest.export.')
  })

  test('auto-enable: a token Slack refuses is said with what to do now and how to make a new one', async () => {
    const { t } = await armed({ token: 'xoxe-1-DEAD' })
    await slackSwitchesOff(t)
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('the token hydra uses for this no longer works')
    expect(t.alerts[0]).toContain('switch **Enable Events** on and save')
    expect(t.alerts[0]).toContain('`hydra slack auto-enable-events`')
  })

  test('auto-enable: with no token, the alert is the one it was, with one line on how to turn this on', async () => {
    const { r, t } = await armed({ token: null })
    await slackSwitchesOff(t)
    expect(r.slack.calls).toEqual([])
    expect(t.alerts).toHaveLength(1)
    const [was, added, ...rest] = t.alerts[0].split('\n')
    expect(was).toStartWith(`⚠️ Slack has probably switched off live events for ${NAME}: 3 catch-up passes found messages`)
    expect(added).toBe('To have hydra turn them back on by itself, run `hydra slack auto-enable-events` once.')
    expect(rest).toEqual([])
    t.apps[0].handler(message({ ts: '4000.000001' }))
    expect(t.alerts[1]).toBe(`✅ Live events are arriving again for ${NAME}.`)
  })

  for (const token of [null, 'xoxe-1-DEAD']) test(`auto-enable: a token handed over after the alert is used in the same shutoff (${token ? 'refused before' : 'none before'})`, async () => {
    const { r, t } = await armed({ token })
    await slackSwitchesOff(t)
    await missedPass(t, 40)
    expect(t.alerts).toHaveLength(1) // not said again
    await r.token().take(r.slack.refresh)
    await missedPass(t, 41)
    await Bun.sleep(5)
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
    t.apps[0].wire(botsOwn('4000.000001'))
    expect(t.alerts).toHaveLength(2)
    expect(t.alerts[1]).toContain('Live events are back on for')
  })

  test('auto-enable: a message still on its way to the socket does not count against a switch-on', async () => {
    const { t } = await armed()
    await slackSwitchesOff(t)
    t.tick(10 * 60_000)
    t.state.history = [...t.state.history, { ts: ((t.now() - 5_000) / 1000).toFixed(6), user: 'UB', text: mention }]
    await t.listener.runCatchUp(true, 'periodic')
    await Bun.sleep(5)
    expect(t.alerts).toEqual([])
  })

  test('auto-enable: a listener stopped while it asks Slack sends nothing and says nothing', async () => {
    const { r, t } = await armed()
    r.slack.during = m => { if (m === 'tooling.tokens.rotate') t.listener.stop() }
    await slackSwitchesOff(t)
    expect(r.slack.of('apps.manifest.update')).toEqual([])
    expect(t.alerts).toEqual([])
  })

  test('the bot\'s own messages arriving live show events are on: no switched-off alert, token or none', async () => {
    const t = setup()
    await t.listener.start()
    await t.listener.runCatchUp(true, 'periodic')
    for (let n = 1; n <= EVENTS_OFF_AFTER_PASSES; n++) { t.apps[0].wire({ ...botsOwn(`400${n}.000001`), channel: CH, channel_type: 'channel' }); await missedPass(t, n) }
    expect(t.listener.health().eventsOff).toBe(false)
    expect(t.alerts.filter(a => a.includes('switched off'))).toEqual([])
  })

  test('own messages live while people\'s are missed: the third such pass says some are lost, once an hour, with no switch-on', async () => {
    const { r, t } = await armed()
    await t.listener.runCatchUp(true, 'periodic')
    for (let n = 1; n <= 4; n++) { // sparse: a message is missed, the bot answers live, a quiet pass follows
      await missedPass(t, n)
      t.apps[0].wire(botsOwn(`400${n}.000001`))
      const edit: RawEvent = { channel: 'D0OP', channel_type: 'im', subtype: 'message_changed', ts: `400${n}.000002`, message: { ts: `400${n}.000001`, bot_id: 'BBOT' } }
      t.apps[0].wire(edit)
      t.apps[0].handler(edit) // Bolt hands on the bot's own edit: only the message inside names the bot
      t.tick(10 * 60_000)
      await t.listener.runCatchUp(true, 'periodic')
      expect(t.alerts).toHaveLength(n < EVENTS_OFF_AFTER_PASSES ? 0 : 1)
    }
    expect(t.alerts[0]).toContain('message(s) the live stream never delivered')
    expect(r.slack.calls).toEqual([])
    t.tick(60 * 60_000)
    await t.listener.runCatchUp(true, 'periodic')
    await missedPass(t, 9)
    expect(t.alerts).toHaveLength(2)
    t.apps[0].handler(message({ ts: '4100.000001' })) // someone else's: the count starts again
    await t.listener.runCatchUp(true, 'periodic')
    t.tick(61 * 60_000)
    await t.listener.runCatchUp(true, 'periodic')
    await missedPass(t, 10)
    expect(t.alerts).toHaveLength(2)
  })

  test('a shutoff that starts after an own message is still found, three silent passes later', async () => {
    const { r, t } = await armed()
    await t.listener.runCatchUp(true, 'periodic')
    await missedPass(t, 1)
    t.tick(60_000)
    t.apps[0].wire(botsOwn('4001.000001'))
    for (let n = 2; n <= 4; n++) await missedPass(t, n)
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
  })

  test('after its own message proves a switch-on, what was missed before is not said as lost', async () => {
    const { t } = await armed()
    await slackSwitchesOff(t)
    t.tick(5 * 60_000)
    t.state.history = [...t.state.history, { ts: stamp(t, 40), user: 'UB', text: mention }]
    t.apps[0].wire(botsOwn('4001.000001'))
    t.alerts.length = 0
    t.tick(5 * 60_000)
    await t.listener.runCatchUp(true, 'periodic')
    expect(t.alerts).toEqual([])
  })

  test('auto-enable: a live event while Slack is refusing: no word that events are off', async () => {
    const { r, t } = await armed()
    r.slack.fail['apps.manifest.export'] = 'app_not_found'
    r.slack.during = m => { if (m === 'apps.manifest.export') t.apps[0].handler(message({ ts: '4000.000001' })) }
    await slackSwitchesOff(t)
    expect(t.alerts).toEqual([])
  })

  test('auto-enable: a count that may include this daemon\'s own lost socket does not stop a switch-on', async () => {
    const { r, t } = await armed()
    t.apps[0].client.emit('close') // dropped, not closed by Slack: the next count is not sure
    t.apps[0].client.emit('connecting')
    t.apps[0].slack.counted(2, APP_ID)
    t.apps[0].client.emit('connected')
    await Bun.sleep(20)
    await slackSwitchesOff(t)
    expect(r.slack.of('apps.manifest.update')).toHaveLength(1)
  })

  for (const [manifest, says] of [
    [{ settings: { socket_mode_enabled: true } }, ['under **Subscribe to bot events**', '/event-subscriptions)']],
    [{ settings: { event_subscriptions: { bot_events: ['message.im'] } } }, ['/socket-mode) and switch **Enable Socket Mode** on', '/event-subscriptions)']],
  ] as const) test(`auto-enable: the alert names the setting to turn on: ${says[0]}`, async () => {
    const { r, t } = await armed()
    r.slack.manifest = manifest
    await slackSwitchesOff(t)
    expect(t.alerts).toHaveLength(1)
    for (const s of says) expect(t.alerts[0]).toContain(s)
    const asked = r.slack.calls.length
    await missedPass(t, 40)
    expect(r.slack.calls).toHaveLength(asked) // the operator has it now: Slack is not asked again in this shutoff
    expect(t.alerts).toHaveLength(1)
  })

  test('a replaced connection\'s event does not count as live', async () => {
    const { t } = await armed()
    await slackSwitchesOff(t)
    const old = t.apps[0]
    t.listener.onResume()
    await Bun.sleep(20)
    expect(t.apps.length).toBeGreaterThan(1)
    old.wire(botsOwn('4000.000001'))
    expect(t.listener.health().eventsSwitchedOn).toBe(true)
  })

  test('messages that catch-up finds after reconnects never count toward live events off', async () => {
    const t = setup()
    await t.listener.start()
    await t.listener.runCatchUp(true, 'periodic')
    for (let n = 1; n <= EVENTS_OFF_AFTER_PASSES + 2; n++) {
      t.tick(10 * 60_000)
      t.apps[0].client.emit('reconnecting')
      t.tick(30_000)
      t.state.history = [...t.state.history, { ts: stamp(t, n), user: 'UB', text: mention }] // posted during the gap
      t.apps[0].client.emit('connected')
      await Bun.sleep(20) // the reconnect's pass fills the gap
      await t.listener.runCatchUp(true, 'periodic')
    }
    expect(t.logs.filter(l => l.includes('catch-up (reconnected') && l.includes('1 message(s)'))).toHaveLength(EVENTS_OFF_AFTER_PASSES + 2)
    expect(t.alerts).toHaveLength(0)
    expect(t.listener.health().eventsOff).toBe(false)
    // Held passes still count from there: the reconnects neither counted nor hid the episode.
    for (let n = 1; n <= EVENTS_OFF_AFTER_PASSES; n++) await missedPass(t, 100 + n)
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('switched off live events')
  })

  test('one pass at a time: a request during a pass runs once more afterwards', async () => {
    const t = setup()
    await t.listener.start()
    const slow = t.listener.runCatchUp(true, 'periodic')
    const queued = await t.listener.runCatchUp(true, 'periodic')
    expect(queued).toBeNull()
    await slow
    await Bun.sleep(20)
    expect(t.logs.filter(l => l.includes('slack connector: catch-up (queued')).length).toBe(1)
  })
})

describe('health and alerts', () => {
  test('down past five minutes alerts once, and recovery says so once', async () => {
    const t = setup()
    await t.listener.start()
    t.apps[0].client.emit('disconnected')
    t.tick(DOWN_ALERT_AFTER_MS + 60_000)
    expect(t.listener.health().state).toBe('down')
    await t.listener.checkAlerts()
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('has been down'))).toHaveLength(1)
    t.apps[0].client.emit('connected')
    await t.listener.checkAlerts()
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('connected again'))).toHaveLength(1)
  })

  test('a catch-up that has not completed for a long time alerts once and clears when one completes', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(CATCH_UP_STALE_AFTER_MS + 60_000)
    await t.listener.checkAlerts()
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('catch-up pass has not completed'))).toHaveLength(1)
    await t.listener.runCatchUp(true, 'periodic')
    t.tick(CATCH_UP_STALE_AFTER_MS + 60_000)
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('catch-up pass has not completed'))).toHaveLength(2)
  })

  test('after a sleep, the catch-up alarm counts awake time, and when it does fire it names the sleep', async () => {
    const t = setup()
    await t.listener.start()
    t.state.historyError = 'ratelimited' // no pass completes from here on
    t.tick(5 * 60_000)
    t.sleep(99 * 60_000)
    await Bun.sleep(20)
    expect(t.logs).toContain('daemon: resumed after 99m (the machine was asleep for 99m)\n')
    expect(t.logs.some(l => l.includes('slack connector: catch-up (resumed, deep): incomplete'))).toBe(true)
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('catch-up pass has not completed'))).toHaveLength(0) // 5 min awake, not 104
    t.tick(CATCH_UP_STALE_AFTER_MS - 5 * 60_000 - 60_000)
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('catch-up pass has not completed'))).toHaveLength(0)
    t.tick(60_000)
    await t.listener.checkAlerts()
    expect(t.alerts).toEqual([`⚠️ The Slack catch-up pass has not completed for 25 min awake (the machine was asleep for 99 min; ratelimited). Live delivery is unaffected, but a gap would not be filled. \`hydra health\` shows the last pass and why it failed.`])
  })

  test('a socket that closed just before a sleep is down for its awake minutes on wake, not the sleep: no down alert', async () => {
    const t = setup()
    await t.listener.start()
    t.state.network = false // the supervisor cannot replace it on wake
    t.apps[0].client.emit('close')
    t.tick(60_000)
    t.sleep(99 * 60_000)
    await Bun.sleep(20)
    expect(t.listener.health()).toMatchObject({ state: 'down', downMin: 1 })
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('has been down'))).toHaveLength(0)
    t.tick(DOWN_ALERT_AFTER_MS)
    await t.listener.checkAlerts()
    expect(t.alerts.filter(a => a.includes('has been down for 6 min'))).toHaveLength(1)
  })

  test('a resume replaces the socket at once and runs one resumed pass', async () => {
    const t = setup()
    await t.listener.start()
    t.tick(5 * 60_000)
    t.sleep(99 * 60_000)
    await Bun.sleep(20)
    expect(t.apps).toHaveLength(2) // a fresh socket, before any timer noticed the old one
    expect(t.logs.filter(l => l.includes('slack connector: catch-up (resumed, deep): done'))).toHaveLength(1)
    expect(t.logs.some(l => l.includes('slack connector: catch-up (reconnected'))).toBe(false)
  })

  test('health before start and after stop is off', async () => {
    const t = setup()
    expect(t.listener.health().state).toBe('off')
    await t.listener.start()
    t.listener.stop()
    expect(t.listener.health().state).toBe('off')
    expect(t.apps[0].stopped).toBe(true)
  })
})

describe('readReplies: the bot first, the operator where the bot is not a member', () => {
  const page = { messages: [{ ts: '1.000002' }] }
  const script = (answers: Record<string, () => Promise<typeof page>>) => {
    const asked: string[] = []
    return { asked, read: (token: string) => { asked.push(token); return answers[token]() } }
  }
  const fail = (msg: string) => () => Promise.reject(new Error(msg))
  const ok = () => Promise.resolve(page)

  test('the bot reads it: one call, no via', async () => {
    const s = script({ xoxb: ok, xoxp: ok })
    expect(await readReplies(s.read, { bot: 'xoxb', user: 'xoxp' })).toEqual(page)
    expect(s.asked).toEqual(['xoxb'])
  })

  test("the bot isn't a member: read as the operator, via 'user'; the bot is still asked first, so an invite moves it back", async () => {
    const s = script({ xoxb: fail('An API error occurred: not_in_channel'), xoxp: ok })
    expect(await readReplies(s.read, { bot: 'xoxb', user: 'xoxp' })).toEqual({ ...page, via: 'user' })
    expect(s.asked).toEqual(['xoxb', 'xoxp'])
  })

  test('without a user token, or on any other bot error, the bot error stands', async () => {
    await expect(readReplies(script({ xoxb: fail('An API error occurred: not_in_channel') }).read, { bot: 'xoxb' })).rejects.toThrow('not_in_channel')
    const s = script({ xoxb: fail('An API error occurred: ratelimited'), xoxp: ok })
    await expect(readReplies(s.read, { bot: 'xoxb', user: 'xoxp' })).rejects.toThrow('ratelimited')
    expect(s.asked).toEqual(['xoxb'])
  })

  test("the operator can't read it either: the bot's not_in_channel is kept, so catch-up lets go of that thread", async () => {
    for (const why of ['not_in_channel', 'thread_not_found']) {
      const s = script({ xoxb: fail('An API error occurred: not_in_channel'), xoxp: fail(`An API error occurred: ${why}`) })
      await expect(readReplies(s.read, { bot: 'xoxb', user: 'xoxp' })).rejects.toThrow(`not_in_channel; as the operator: An API error occurred: ${why}`)
    }
  })

  test("a refused operator token is said as such: catch-up skips the thread and keeps it", async () => {
    for (const why of ['token_revoked', 'invalid_auth', 'An API error occurred: missing_scope (the token needs groups:history)']) {
      const s = script({ xoxb: fail('An API error occurred: not_in_channel'), xoxp: fail(`An API error occurred: ${why}`) })
      const err = await readReplies(s.read, { bot: 'xoxb', user: 'xoxp' }).then(() => new Error('read'), (e: Error) => e)
      expect(err.message).toBe(`the operator's Slack token was refused (An API error occurred: ${why})`)
      expect(err.message).not.toContain('not_in_channel')
    }
  })

  test("a passing failure of the operator's read is thrown as itself, without not_in_channel: the pass retries, nothing is let go", async () => {
    const s = script({ xoxb: fail('An API error occurred: not_in_channel'), xoxp: fail('An API error occurred: ratelimited') })
    const err = await readReplies(s.read, { bot: 'xoxb', user: 'xoxp' }).then(() => new Error('read'), (e: Error) => e)
    expect(err.message).toBe('An API error occurred: ratelimited')
  })
})

describe('an old single-app config runs unchanged', () => {
  const ALL = ['channels:history', 'users:read', 'im:history', 'im:read', 'reactions:write', 'chat:write', 'files:write']
  test('routes: a tag in the listened channel goes to its specialist, and the conversation id has no app in it', async () => {
    const t = setup({ scopes: ALL })
    await t.listener.start()
    const d = route(t.listener.view()!.hydra, { from: 'slack:UB', at: [`slack:${CH}`].map(mustParsePlace), addressed: true, app: 'default' })
    expect(d).toMatchObject({ fate: 'deliver', to: 'helper', via: 'rule' })
    t.apps[0].handler(message({ ts: '1100.000001' }))
    await t.watcher.flush()
    expect(t.watcher.get(CH, '1100.000001')).toMatchObject({ specialist: 'helper' })
    expect(t.watcher.get(CH, '1100.000001')!.app).toBeUndefined()
  })

  test('health: the one line it always printed, and `listener` still there beside `apps`', async () => {
    const t = setup({ scopes: ALL })
    await t.listener.start()
    const h = t.listener.health()
    expect(h).toMatchObject({ state: 'up', downMin: null, catchUp: { ok: true }, missingScopes: [] })
    expect(slackHealthLines({ listener: h, apps: { default: h }, conversations: 1, readAsOperator: 0, owed: 0, oldestOwedAgeMin: null })).toEqual(['slack connector: up · catch-up ok 0 min ago · 1 conversation · 0 owed'])
    expect(slackHealthLines({ conversations: 0, readAsOperator: 0, owed: 3, oldestOwedAgeMin: 12 })).toEqual(['slack connector: off · 0 conversations · 3 owed, oldest 12 min'])
  })

  test('nothing the connector logs or alerts calls it a listener, and every "slack" log prefix says "slack connector"', async () => {
    const off = setup({ tokens: { app: TOKENS.app } })
    await off.listener.start()
    const t = setup({ scopes: [] })
    await t.listener.start()
    await t.listener.runCatchUp(true, 'retry')
    t.apps[0].client.emit('disconnected')
    t.tick(DOWN_ALERT_AFTER_MS + 60_000)
    await t.listener.checkAlerts()
    const said = [...off.logs, ...t.logs, ...t.alerts]
    expect(said.length).toBeGreaterThan(3)
    for (const l of said) expect(l).not.toMatch(/slack listener/i)
    for (const l of [...off.logs, ...t.logs]) if (/^daemon: slack/.test(l)) expect(l).toStartWith('daemon: slack connector')
  })

  test('alert wording: no app is named', async () => {
    const t = setup({ scopes: ALL })
    await t.listener.start()
    t.apps[0].client.emit('disconnected')
    t.tick(DOWN_ALERT_AFTER_MS + 60_000)
    await t.listener.checkAlerts()
    t.apps[0].client.emit('connected')
    await t.listener.checkAlerts()
    expect(t.alerts).toEqual([
      '⚠️ The Slack connector has been down for 6 min awake. Mentions are not arriving live; the catch-up pass replays them once it reconnects. Check the tokens and the app\'s Socket Mode setting at api.slack.com/apps; `hydra health` shows its state.',
      '✅ The Slack connector is connected again.',
    ])
  })

  test('the scope check names the fix without an app', async () => {
    const t = setup({ scopes: ['channels:history'] })
    await t.listener.start()
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toMatch(/^⚠️ The Slack bot token lacks users:read \(sender names\); /)
    expect(t.alerts[0]).toContain('`hydra slack manifest`')
  })
})

describe('the scope check alerts for what was declared, once per episode', () => {
  const FULL = ['channels:history', 'users:read', 'im:history', 'im:read', 'reactions:write', 'chat:write', 'files:write']
  const without = (...gone: string[]) => FULL.filter(sc => !gone.includes(sc))
  const memory = (): ToldScopes => { const m = new Map<string, string>(); return { get: a => m.get(a), set: (a, k) => { if (k === null) m.delete(a); else m.set(a, k) } } }

  test('a token with no im:* where only the operator’s own Slack address asks for DMs: no alert at boot, and health says what is missing', async () => {
    // BASE: the operator has a Slack address; a specialist listens on a channel; nothing names slack:app-dm:*.
    const t = setup({ scopes: without('im:history', 'im:read') })
    await t.listener.start()
    expect(t.alerts).toEqual([])
    expect(t.listener.health().missingScopes?.map(m => m.any[0])).toEqual(['im:history', 'im:read'])
    expect(t.logs.join()).toContain('WARN dms needs im:history')
    expect(implicitScopeOptions(t.listener.view()!.hydra)).toEqual(['dms', 'catching up DMs opened while disconnected', 'reply attachments'])
    expect(slackHealthLines({ listener: t.listener.health(), conversations: 0, readAsOperator: 0, owed: 0, oldestOwedAgeMin: null })[0]).toContain('· missing im:history (dms); im:read (catching up DMs opened while disconnected)')
  })

  test('a token without files:write (an app installed before replies could attach files): no alert, and health says reply attachments need it', async () => {
    const t = setup({ scopes: without('files:write') })
    await t.listener.start()
    expect(t.alerts).toEqual([])
    expect(t.listener.health().missingScopes).toEqual([{ option: 'reply attachments', any: ['files:write'] }])
    expect(slackHealthLines({ listener: t.listener.health(), conversations: 0, readAsOperator: 0, owed: 0, oldestOwedAgeMin: null })[0]).toContain('· missing files:write (reply attachments)')
  })

  test('the same DM scopes, when a specialist names slack:app-dm:*, are declared: they alert', async () => {
    const t = setup({ scopes: without('im:history', 'im:read'), toml: alsoHeard(oneListener(CH, "helper", "[\"role:anyone\"]"), "helper", "slack:app-dm:*") })
    await t.listener.start()
    expect(t.alerts).toHaveLength(1)
    expect(t.alerts[0]).toContain('im:history (dms)')
  })

  test('a declared place’s missing scope alerts once; a second boot does not say it again; complete again, then missing again, alerts again', async () => {
    const told = memory()
    const boot = async (scopes: string[]) => { const t = setup({ scopes, told }); await t.listener.start(); return t }
    const first = await boot(without('channels:history'))
    expect(first.alerts).toHaveLength(1)
    expect(first.alerts[0]).toContain('channels:history or groups:history (channels)')
    expect((await boot(without('channels:history'))).alerts).toEqual([])   // the next boot: the same episode
    expect((await boot(FULL)).alerts).toEqual([])                          // complete again: the episode ends
    expect((await boot(without('channels:history'))).alerts).toHaveLength(1)
  })

  test('a missing-scope alert posted nowhere is not marked as said: the next boot says it, and only then is it marked', async () => {
    const told = memory()
    const said: string[] = []
    const boot = async (posted: boolean) => { const t = setup({ scopes: without('channels:history'), told, alert: async text => { said.push(text); return posted } }); await t.listener.start(); await Bun.sleep(0) }
    await boot(false)
    expect([said.length, told.get('default')]).toEqual([1, undefined])
    await boot(true)
    expect([said.length, told.get('default')]).toEqual([2, 'channels'])
    await boot(true)
    expect(said).toHaveLength(2)
  })

  test('within one run, a reconnect that finds the same scope missing says nothing more', async () => {
    const t = setup({ scopes: without('channels:history') })
    await t.listener.start()
    t.apps[0].client.emit('disconnected')
    t.apps[0].client.emit('connected')
    await Bun.sleep(10)
    expect(t.alerts.filter(a => a.includes('bot token'))).toHaveLength(1)
  })
})

describe("the operator's own app hears DMs and group DMs", () => {
  const USER = (toml: string) => toml.replace('socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"', 'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"\noperator_token_env = "HYDRA_SLACK_USER_TOKEN"')
  const CONF = (rules: string) => USER(oneListener(CH, 'helper', '["role:anyone"]', `[people.alice]\naddresses = ["slack:UALICE"]\n[specialists.desk]\nworkdir = "/w/desk"\nreachable_by = ["role:anyone"]\n${rules}`))
  const BOT_LIST = [{ channel: 'D0BOT0001', user: 'UOP' }]
  const USER_LIST = [{ channel: 'D0BOT0001', user: BOT }, { channel: 'D0ALICE01', user: 'UALICE' }, { channel: 'D0NOBODY1', user: 'UNOBODY' }]
  const reads = (t: ReturnType<typeof setup>, name: string) => t.apps[0].apiCalls.filter(c => c === name).length
  const live = (t: ReturnType<typeof setup>, e: Partial<RawEvent>) => { t.apps[0].handler({ ts: '1793000001.000001', user: 'UALICE', text: 'hi', ...e } as RawEvent) }
  const settle = async (t: ReturnType<typeof setup>) => { await Bun.sleep(5); await t.watcher.flush() }
  const RULE = '[[rules]]\nplace = "slack:person-dm:alice"\ntarget = "specialist:desk"\n'

  test("the bot's own DM list says which DM is the bot's (the operator's goes to main); the user's list names a DM with a person, or nobody", async () => {
    const t = setup({ toml: CONF(RULE), dms: BOT_LIST, otherParties: USER_LIST })
    await t.listener.start()
    const opened = t.watcher.list().length
    live(t, { channel: 'D0BOT0001', user: 'UOP', channel_type: 'im', text: 'to the bot' })
    live(t, { channel: 'D0ALICE01', ts: '1793000002.000001', channel_type: 'im', text: 'from alice' })
    live(t, { channel: 'D0NOBODY1', ts: '1793000003.000001', user: 'UNOBODY', channel_type: 'im', text: 'from someone not in people' })
    await settle(t)
    expect(t.sent.filter(m => m.includes('place="slack:app-dm:default"'))).toHaveLength(1)
    expect(t.sent.filter(m => m.includes('place="slack:person-dm:alice"'))).toHaveLength(1)
    expect(t.sent.some(m => m.includes('not in people'))).toBe(false)
    expect(t.watcher.list().length).toBe(opened + 2)
    expect(reads(t, 'otherParties')).toBe(1)
    expect(t.apps[0].apiCalls.filter(c => c.startsWith('react:'))).toEqual([])
  })

  test("without the user scope the lookup fails: the DM with the bot still works, a DM with a person is dropped, and the log says why", async () => {
    const t = setup({ toml: CONF(RULE), dms: BOT_LIST, otherParties: new Error('missing_scope') })
    await t.listener.start()
    live(t, { channel: 'D0BOT0001', user: 'UOP', channel_type: 'im', text: 'to the bot' })
    live(t, { channel: 'D0ALICE01', ts: '1793000002.000001', channel_type: 'im', text: 'from alice' })
    await settle(t)
    expect(t.sent.some(m => m.includes('to the bot') && m.includes('place="slack:app-dm:default"'))).toBe(true)
    expect(t.sent.some(m => m.includes('from alice'))).toBe(false)
    expect(t.logs.join()).toContain('needs im:read on the user token')
  })

  test('a failed user list is read once a minute however many DMs ask; the next window reads again', async () => {
    const t = setup({ toml: CONF(''), dms: BOT_LIST, otherParties: new Error('missing_scope') })
    await t.listener.start()
    const base = reads(t, 'otherParties')   // the read at connect failed
    live(t, { channel: 'D0ALICE01', channel_type: 'im', text: 'one' })
    live(t, { channel: 'D0BOB00001', ts: '1793000002.000001', channel_type: 'im', text: 'two' })
    await settle(t)
    expect(reads(t, 'otherParties') - base).toBe(0)
    // A failed lookup never names a DM as the bot's: the operator's own message there goes nowhere, opens nothing, and is not slack:app-dm:*.
    const opened = t.watcher.list().length
    live(t, { channel: 'D0ALICE01', ts: '1793000003.000001', user: 'UOP', channel_type: 'im', text: 'the operator, in a DM the lookup could not name' })
    await settle(t)
    expect(t.sent.some(m => m.includes('the operator, in a DM'))).toBe(false)
    expect(t.watcher.list().length).toBe(opened)
    expect(placesOf(t.listener.view()!, 'D0ALICE01')).not.toContain('slack:app-dm:*')
    t.tick(DM_LIST_BACKOFF_MS + 1)
    live(t, { channel: 'D0CARA0001', ts: '1793000004.000001', channel_type: 'im', text: 'three' })
    live(t, { channel: 'D0FOUR0001', ts: '1793000005.000001', channel_type: 'im', text: 'four' })
    await settle(t)
    expect(reads(t, 'otherParties') - base).toBe(1)
  })

  test('a DM on neither list is read for once on each, then dropped without another read', async () => {
    const t = setup({ toml: CONF(''), dms: BOT_LIST, otherParties: USER_LIST })
    await t.listener.start()
    const bots = reads(t, 'dms'), users = reads(t, 'otherParties')
    live(t, { channel: 'D0NEW00001', channel_type: 'im', text: 'a DM on neither list' })
    live(t, { channel: 'D0NEW00001', ts: '1793000002.000001', channel_type: 'im', text: 'and again' })
    await settle(t)
    expect(t.sent.some(m => m.includes('neither list') || m.includes('and again'))).toBe(false)
    expect(reads(t, 'dms') - bots).toBe(1)
    expect(reads(t, 'otherParties') - users).toBe(1)
  })

  test("a DM opened while the bot's list is being read is read for again: a brand-new DM with the bot is never left nameless", async () => {
    const ctl: { fn: () => Promise<{ channel: string; user?: string }[]> } = { fn: async () => [] }
    const t = setup({ toml: CONF(''), dms: () => ctl.fn(), otherParties: [] })
    await t.listener.start()
    const base = reads(t, 'dms')
    let release!: (v: { channel: string }[]) => void
    ctl.fn = () => new Promise(r => { release = r })
    live(t, { channel: 'D0ALICE01', channel_type: 'im', text: 'from alice' })
    await Bun.sleep(2)
    t.tick(5)   // the operator opens a DM with the bot after that read began
    live(t, { channel: 'D0BOT0001', ts: '1793000002.000001', user: 'UOP', channel_type: 'im', text: 'first message to the bot' })
    ctl.fn = async () => [{ channel: 'D0BOT0001' }]
    release([])   // the read in flight began before it, and lacks it
    await settle(t)
    expect(t.sent.some(m => m.includes('first message to the bot'))).toBe(true)
    expect(reads(t, 'dms') - base).toBe(2)
  })

  test("a DM with a person opened while the user's list is being read is read for again, and named", async () => {
    const ctl: { fn: () => Promise<{ channel: string; user?: string }[]> } = { fn: async () => [] }
    const t = setup({ toml: CONF(RULE), dms: [], otherParties: () => ctl.fn() })
    await t.listener.start()
    const base = reads(t, 'otherParties')
    let release!: (v: { channel: string }[]) => void
    ctl.fn = () => new Promise(r => { release = r })
    live(t, { channel: 'D0OTHER001', user: 'UOTHER', channel_type: 'im', text: 'first read starts here' })
    await Bun.sleep(2)
    t.tick(5)
    live(t, { channel: 'D0ALICE01', ts: '1793000002.000001', channel_type: 'im', text: 'alice, a new DM' })
    ctl.fn = async () => [{ channel: 'D0ALICE01', user: 'UALICE' }]
    release([])
    await settle(t)
    expect(t.sent.some(m => m.includes('alice, a new DM') && m.includes('place="slack:person-dm:alice"'))).toBe(true)
    expect(reads(t, 'otherParties') - base).toBe(2)
  })

  test("a group DM is told by its channel_type (its id looks like a channel's), and is delivered only where a rule or listener names slack:group-dm:* or its id", async () => {
    const t = setup({ toml: CONF('[[rules]]\nplace = "slack:group-dm:*"\ntarget = "specialist:desk"\n'), dms: [], otherParties: [] })
    await t.listener.start()
    const base = reads(t, 'otherParties')
    live(t, { channel: 'G0GROUP01', channel_type: 'mpim', text: 'group hello' })
    live(t, { channel: 'C0GROUP02', ts: '1793000002.000001', channel_type: 'mpim', text: 'a newer group DM, whose id starts with C' })
    await settle(t)
    expect(t.sent.filter(m => m.includes(`place="slack:group-dm:G0GROUP01"`) || m.includes(`place="slack:group-dm:C0GROUP02"`))).toHaveLength(2)
    expect(reads(t, 'otherParties') - base).toBe(0)
    const none = setup({ toml: USER(TOML), dms: [], otherParties: [] })
    await none.listener.start()
    live(none, { channel: 'G0GROUP01', channel_type: 'mpim', text: 'group hello' })
    await settle(none)
    expect(none.sent.some(m => m.includes('group hello'))).toBe(false)
  })

  test("an app with no operator token hears only the bot's DMs: every DM is the bot's, and it reads no list", async () => {
    const t = setup({ toml: TOML + `[people.bea]\naddresses = ["slack:UB"]\nroles = ["owner"]\n[specialists.assistant]\nworkdir = "/w/a"\nreachable_by = ["role:owner"]\n[[rules]]\nplace = "slack:app-dm:*"\ntarget = "specialist:assistant"\n`, dms: [], otherParties: [] })
    await t.listener.start()
    const base = reads(t, 'dms')
    live(t, { channel: 'D0BEA0001', user: 'UB', channel_type: 'im', text: 'a DM to the bot' })
    await settle(t)
    expect(t.sent.some(m => m.includes('a DM to the bot'))).toBe(true)
    expect(reads(t, 'otherParties')).toBe(0)
    expect(reads(t, 'dms') - base).toBe(0)
  })
})

describe('rewriting a message through the connection', () => {
  const THREAD = `${CH}:2000.000001`
  const thread = (...m: RawMessage[]) => ({ [THREAD]: [{ ts: '2000.000001', user: 'UB' }, ...m] })

  test('whose a message is: the bot’s (by user or bot id), the operator’s, or someone else’s', async () => {
    const t = setup({ operatorId: 'UOP', threads: thread({ ts: '2001.000001', user: BOT, bot_id: 'BBOT' }, { ts: '2002.000001', bot_id: 'BBOT' }, { ts: '2003.000001', user: 'UOP' }, { ts: '2004.000001', user: 'UB' }) })
    await t.listener.start()
    const of = (ts: string) => t.listener.author(CH, ts, '2000.000001')
    expect(await of('2001.000001')).toBe('app')
    expect(await of('2002.000001')).toBe('app')
    expect(await of('2003.000001')).toBe('operator')
    expect(await of('2004.000001')).toBe('other')
    await expect(of('2999.000001')).rejects.toThrow('message 2999.000001 was not found')
  })

  test('the operator is known only with the operator’s token: without one their message is someone else’s', async () => {
    const t = setup({ threads: thread({ ts: '2003.000001', user: 'UOP' }) })
    await t.listener.start()
    expect(await t.listener.author(CH, '2003.000001', '2000.000001')).toBe('other')
  })

  test('a reply is found when Slack puts the thread’s first message ahead of it, and a nested reply is not a top-level conversation’s', async () => {
    const t = setup({ threads: thread({ ts: '2001.000001', user: BOT }), operatorId: 'UOP' })
    await t.listener.start()
    // The fake serves a thread whole; a reply is the second message of the page, as Slack serves it.
    expect(await t.listener.author(CH, '2001.000001', '2000.000001')).toBe('app')
    const top = setup({ threads: { [`${CH}:3000.000001`]: [{ ts: '3000.000001', user: 'UB' }, { ts: '3001.000001', thread_ts: '3000.000001', user: BOT }], [`${CH}:3001.000001`]: [{ ts: '3001.000001', thread_ts: '3000.000001', user: BOT }] } })
    await top.listener.start()
    await expect(top.listener.author(CH, '3001.000001', undefined)).rejects.toThrow('is a reply inside the thread 3000.000001')
    expect(await top.listener.author(CH, '3001.000001', '3000.000001')).toBe('app')
  })

  test('a top-level message is read as its own thread', async () => {
    const t = setup({ threads: { [`${CH}:3000.000001`]: [{ ts: '3000.000001', user: BOT }] } })
    await t.listener.start()
    expect(await t.listener.author(CH, '3000.000001', undefined)).toBe('app')
    expect(t.apps[0].apiCalls).toContain('replies:3000.000001')
  })

  test('edit and delete reach the client with the writer named, and need a connection', async () => {
    const t = setup()
    await expect(t.listener.edit(CH, '1.000001', 'x', 'app')).rejects.toThrow('Slack is not connected')
    await t.listener.start()
    await t.listener.edit(CH, '2001.000001', 'new', 'app')
    await t.listener.edit(CH, '2001.000001', 'newer', 'operator')
    await t.listener.remove(CH, '2001.000001', 'operator')
    expect(t.apps[0].apiCalls.filter(c => /^(edit|remove)/.test(c))).toEqual([`edit:app:${CH}:2001.000001:new`, `edit:operator:${CH}:2001.000001:newer`, `remove:operator:${CH}:2001.000001`])
  })
})

describe('reading a conversation through the connection (fetch_messages)', () => {
  test('a thread: its newest messages oldest first, the bot’s own as “me”, a person by name, files counted; it needs a connection', async () => {
    const t = setup({ threads: { [`${CH}:2000.000001`]: [
      { ts: '2000.000001', user: 'UB', text: 'first' },
      { ts: '2001.000001', user: BOT, text: 'answer' },
      { ts: '2002.000001', bot_id: 'BOTHER', text: 'other bot' },
      { ts: '2003.000001', user: 'UX', text: 'line\ntwo', files: [{ id: 'F1' }] },
      { ts: '2004.000001', user: 'UB', app_id: 'A9', text: 'merge it' },
      { ts: '2005.000001', user: BOT, app_id: 'A1', text: 'done' },
    ] } })
    await expect(t.listener.read(CH, '2000.000001', 10, false)).rejects.toThrow('Slack is not connected')
    await t.listener.start()
    expect(await t.listener.read(CH, '2000.000001', 10, false)).toEqual([
      { ts: '2000.000001', author: 'Bea B', mine: false, text: 'first', files: 0 },
      { ts: '2001.000001', author: 'me', mine: true, text: 'answer', files: 0 },
      { ts: '2002.000001', author: 'BOTHER', mine: false, byApp: true, text: 'other bot', files: 0 },
      { ts: '2003.000001', author: 'UX', mine: false, text: 'line\ntwo', files: 1 },
      // An app's post with a person's token: the person's name, and the mark. The bot's own needs none.
      { ts: '2004.000001', author: 'Bea B', mine: false, byApp: true, text: 'merge it', files: 0 },
      { ts: '2005.000001', author: 'me', mine: true, text: 'done', files: 0 },
    ])
    expect((await t.listener.read(CH, '2000.000001', 2, false)).map(m => m.ts)).toEqual(['2004.000001', '2005.000001'])
  })

  test('a thread is read with the bot’s token alone unless the caller says the operator’s may read it', async () => {
    const t = setup({ threads: { [`${CH}:2000.000001`]: [{ ts: '2000.000001', user: 'UB', text: 'first' }] } })
    await t.listener.start()
    t.apps[0].apiCalls.length = 0
    await t.listener.read(CH, '2000.000001', 10, false)
    await t.listener.read(CH, '2000.000001', 10, true)
    expect(t.apps[0].apiCalls).toEqual(['replies:2000.000001:botOnly', 'replies:2000.000001'])
  })

  test('a thread longer than a page is read to its end: its newest messages, its first message once, oldest first', async () => {
    const msgs = Array.from({ length: 25 }, (_, i) => ({ ts: `${3000 + i}.000001`, user: 'UB', text: `m${i}` }))
    const t = setup({ repliesPage: 10, threads: { [`${CH}:3000.000001`]: msgs } })
    await t.listener.start()
    t.apps[0].apiCalls.length = 0
    expect((await t.listener.read(CH, '3000.000001', 7, false)).map(m => m.text)).toEqual(['m18', 'm19', 'm20', 'm21', 'm22', 'm23', 'm24'])
    expect(t.apps[0].apiCalls).toEqual(['replies:3000.000001:botOnly', 'replies:3000.000001:botOnly@10', 'replies:3000.000001:botOnly@20'])
    expect((await t.listener.read(CH, '3000.000001', 100, false)).map(m => m.text)).toEqual(msgs.map(m => m.text))
  })

  test(`a thread longer than ${READ_MAX_PAGES} pages is refused, never answered with its oldest messages`, async () => {
    const thread = (n: number) => Array.from({ length: n }, (_, i) => ({ ts: `${4000 + i}.000001`, user: 'UB', text: `m${i}` }))
    const t = setup({ repliesPage: 3, threads: { [`${CH}:4000.000001`]: thread(READ_MAX_PAGES * 3 + 1), [`${CH}:5000.000001`]: thread(READ_MAX_PAGES * 3).map(m => ({ ...m, ts: m.ts.replace(/^4/, '5') })) } })
    await t.listener.start()
    await expect(t.listener.read(CH, '4000.000001', 5, false)).rejects.toThrow(`the thread 4000.000001 is longer than ${READ_MAX_PAGES * 200} messages, more than fetch_messages reads: its newest can't be reached`)
    expect((await t.listener.read(CH, '5000.000001', 1, false)).map(m => m.text)).toEqual([`m${READ_MAX_PAGES * 3 - 1}`])
  })

  test('a channel’s or DM’s top level: Slack’s newest-first history, turned oldest first', async () => {
    const t = setup({ history: [{ ts: '1003.000001', user: 'UB', text: 'c' }, { ts: '1002.000001', user: BOT, text: 'b' }, { ts: '1001.000001', user: 'UB', text: 'a' }] })
    await t.listener.start()
    expect((await t.listener.read(CH, undefined, 2, false)).map(m => [m.ts, m.author])).toEqual([['1002.000001', 'me'], ['1003.000001', 'Bea B']])
    expect((await t.listener.read(CH, undefined, 100, false)).map(m => m.ts)).toEqual(['1001.000001', '1002.000001', '1003.000001'])
  })
})
