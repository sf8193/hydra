import { describe, test, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway, DEFAULT_SESSION_CHANNEL, resolveDefaultChannel } from '../../../infra/config.js'
import { registry } from '../../../sessions/registry.js'
import { noteMainChannel } from '../../../sessions/main.js'
import { setSpecialistThread, _reloadSpecialists } from '../../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../../infra/hydra-config.js'
import {
  getConversationTable, slackConversationHealth, bindConversation, formatConversations, conversationRows, operatorBind, operatorUnbind, slackRuntimeDeps, replyInConversation, startSlackListener, stopSlackListener,
} from '../runtime.js'
import { slackSpecialistsOf } from '../../../routing/route.js'
import { sessionCapabilities } from '../../../sessions/tool-surface.js'
import { BASE, TWO_APPS, hydra, view, SALES_BOT } from './slack-config.js'
import { ConversationTable } from '../watch.js'
import * as slackTargets from '../../../app/targets.js'
import { bindSlackDelivery } from '../runtime.js'
bindSlackDelivery(slackTargets)

process.stderr.write = (() => true) as any

const CRM = 'crm-t'
const DEALS = 'deals-t'
const CRM_THREAD = 'crm-thread-1'
const DEALS_THREAD = 'deals-thread-1'
const TOML = `${TWO_APPS}
[specialists.${CRM}]
workdir = "/w/crm"
reachable_by = ["role:anyone"]
home_place = "slack:C9"
[[rules]]
place = "slack:C1"
target = "specialist:${CRM}"
[specialists.${DEALS}]
workdir = "/w/deals"
pinned_to = ["app:sales"]
reachable_by = ["role:anyone"]
home_place = "slack:C8"
[[rules]]
place = "slack:C1"
target = "specialist:${DEALS}"
`
const crm = { threadId: CRM_THREAD }
const deals = { threadId: DEALS_THREAD }

type Post = { channel: string; thread: string | undefined; text: string; app: string | undefined }
const posts: Post[] = []
const sessionIds: string[] = []
const session = (id: string, threadId: string) => {
  sessionIds.push(id)
  registry.set(id, { sessionId: id, tmuxName: id, threadId, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
}
/** One connected view per app: what each app's listener would hand the runtime. */
function configure(toml = TOML, via: Record<string, 'bot' | 'user' | null> = {}) {
  _setHydraConfigForTesting(hydra(toml))
  const views = { default: view(toml, { maxConversations: 5 }), sales: view(toml, { maxConversations: 5, app: 'sales', botUserId: SALES_BOT }) }
  slackRuntimeDeps.view = (app = 'default') => (views as Record<string, ReturnType<typeof view>>)[app] ?? null
  slackRuntimeDeps.readThread = async (_c, ts, app = 'default') => via[app] === null ? null : { via: via[app] ?? 'bot', root: ts }
}
const realPost = slackRuntimeDeps.post
const realRead = slackRuntimeDeps.readThread
beforeEach(() => {
  configure()
  posts.length = 0
  slackRuntimeDeps.post = async (channel, thread, text, app) => { posts.push({ channel, thread, text, app }); return '77.000001' }
  setSpecialistThread(CRM, CRM_THREAD)
  setSpecialistThread(DEALS, DEALS_THREAD)
  session('crm-session', CRM_THREAD)
  session('deals-session', DEALS_THREAD)
})
afterEach(() => {
  for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs, e.app)
  for (const s of sessionIds.splice(0)) registry.delete(s)
  _setHydraConfigForTesting(undefined)
  rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true })
  _reloadSpecialists()
  slackRuntimeDeps.view = () => null
  slackRuntimeDeps.post = realPost
  slackRuntimeDeps.readThread = realRead
  rmSync(join(STATE_DIR, 'slack-watches.json'), { force: true })
  stopSlackListener()
})

describe('replies leave through the app that heard the conversation', () => {
  test('a conversation of app sales posts with sales’s client, and one of `default` with `default`’s', async () => {
    getConversationTable().bind('C1', '5.000001', DEALS, 'tool', 'sales')
    getConversationTable().bind('C1', '6.000001', CRM, 'tool')
    expect(await replyInConversation('deals-session', 'slack:sales:C1:5.000001', 'a quote')).toBe('posted 1 message to slack:sales:C1:5.000001; its link: https://x.slack.com/archives/C1/p77000001?thread_ts=5.000001')
    expect(await replyInConversation('crm-session', 'slack:C1:6.000001', 'a call')).toBe('posted 1 message to slack:C1:6.000001; its link: https://x.slack.com/archives/C1/p77000001?thread_ts=6.000001')
    expect(posts).toEqual([
      { channel: 'C1', thread: '5.000001', text: 'a quote', app: 'sales' },
      { channel: 'C1', thread: '6.000001', text: 'a call', app: 'default' },
    ])
  })

  test('a conversation is one app’s: the same thread named for another app is not open', async () => {
    getConversationTable().bind('C1', '5.000001', DEALS, 'tool', 'sales')
    await expect(replyInConversation('deals-session', 'slack:C1:5.000001', 'x')).rejects.toThrow('slack:C1:5.000001 is not an open conversation')
    expect(posts).toEqual([])
  })

  test('a specialist answers only conversations bound to it, whichever app they came through', async () => {
    getConversationTable().bind('C1', '5.000001', DEALS, 'tool', 'sales')
    await expect(replyInConversation('crm-session', 'slack:sales:C1:5.000001', 'x')).rejects.toThrow(`slack:sales:C1:5.000001 is bound to ${DEALS}, not ${CRM}`)
    expect(posts).toEqual([])
  })

  test('an app that is not connected is said by name, and posts nothing through another', async () => {
    slackRuntimeDeps.post = realPost
    getConversationTable().bind('C1', '5.000001', DEALS, 'tool', 'sales')
    await expect(replyInConversation('deals-session', 'slack:sales:C1:5.000001', 'x')).rejects.toThrow('Slack is not connected for sales')
  })
})

describe('a post with no incoming message speaks as the specialist’s app', () => {
  const home = (extra: string) => TOML.replace(`home_place = "slack:C8"`, `home_place = "slack:C8"\n${extra}`)
  test('speaks_as picks the app; absent, a pinned specialist speaks as its pinned app and an unpinned one as `default`', async () => {
    expect(await replyInConversation('deals-session', 'slack:C8', 'hello')).toContain('posted to deals-t\'s home_place')
    expect(await replyInConversation('crm-session', 'slack:C9', 'hello')).toContain('posted to crm-t\'s home_place')
    expect(posts.map(p => [p.channel, p.app])).toEqual([['C8', 'sales'], ['C9', 'default']])
    // Its thread is a conversation of the app it spoke through.
    expect(getConversationTable().get('C8', '77.000001', 'sales')).toMatchObject({ specialist: DEALS, mentionedBy: 'home', app: 'sales' })
    expect(getConversationTable().get('C9', '77.000001')).toMatchObject({ specialist: CRM, mentionedBy: 'home' })
    expect(getConversationTable().get('C9', '77.000001')).not.toHaveProperty('app')
  })

  test('speaks_as overrides it, and the sales home_place can be named in the app’s own form', async () => {
    configure(TOML.replace(`workdir = "/w/crm"\nreachable_by`, `workdir = "/w/crm"\npinned_to = ["app:default"]\nreachable_by`).replace(`place = "slack:C1"\ntarget = "specialist:${CRM}"`, `place = "slack:C2"\ntarget = "specialist:${CRM}"`).replace(`pinned_to = ["app:sales"]`, `pinned_to = ["app:sales", "app:default"]\nspeaks_as = "app:default"`))
    await replyInConversation('deals-session', 'slack:C8', 'hello')
    expect(posts.map(p => p.app)).toEqual(['default'])
    posts.length = 0
    configure()
    await replyInConversation('deals-session', 'slack:sales:C8', 'hello')
    expect(posts.map(p => p.app)).toEqual(['sales'])
  })
})

describe('a pinned specialist cannot be reached through another app', () => {
  test('a specialist session binds only through its own apps, and says why', async () => {
    await expect(bindConversation(deals, 'slack:C1:5.000001')).rejects.toThrow('deals-t is pinned to app:sales, and this conversation is through app:default')
    await expect(bindConversation(crm, 'slack:sales:C1:5.000001')).rejects.toThrow('app:sales serves only specialists pinned to it (deals-t), and crm-t is not pinned')
    expect(await bindConversation(deals, 'slack:sales:C1:5.000001')).toStartWith(`slack:sales:C1:5.000001 is bound to ${DEALS}`)
    expect(getConversationTable().get('C1', '5.000001', 'sales')?.specialist).toBe(DEALS)
    expect(await bindConversation(crm, 'slack:C1:6.000001')).toStartWith(`slack:C1:6.000001 is bound to ${CRM}`)
  })

  test('a bind names an app hydra.toml declares', async () => {
    await expect(bindConversation(deals, 'slack:ghost:C1:5.000001')).rejects.toThrow('no app "ghost": declare [slack.apps.ghost]; hydra.toml declares app:default, app:sales')
  })

  test('the operator’s bind carries the app, and refuses a specialist pinned elsewhere, or an app that is not declared', async () => {
    await expect(operatorBind('slack:C1:5.000001', `specialist:${DEALS}`)).rejects.toThrow('deals-t is pinned to app:sales, and this conversation is through app:default')
    await expect(operatorBind('slack:sales:C1:5.000001', `specialist:${CRM}`)).rejects.toThrow('app:sales serves only specialists pinned to it')
    await expect(operatorBind('slack:ghost:C1:5.000001', `specialist:${DEALS}`)).rejects.toThrow('no app "ghost"')
    expect(await operatorBind('slack:sales:C1:5.000001', `specialist:${DEALS}`)).toBe(`slack:sales:C1:5.000001 → ${DEALS}`)
    expect(await operatorBind('slack:C1:5.000001', `specialist:${CRM}`)).toBe(`slack:C1:5.000001 → ${CRM}`)
    expect(getConversationTable().list().map(e => [e.app, e.specialist])).toEqual([['sales', DEALS], [undefined, CRM]])
    // main is exempt from pinning.
    expect(await operatorBind('slack:sales:C1:7.000001', 'main')).toBe('slack:sales:C1:7.000001 → main')
    expect(operatorUnbind('slack:sales:C1:5.000001')).toBe('slack:sales:C1:5.000001 is unbound')
    expect(getConversationTable().get('C1', '5.000001', 'sales')).toBeUndefined()
    expect(getConversationTable().get('C1', '5.000001')?.specialist).toBe(CRM)
  })

  test('the list prints every conversation in its own id, the app first where it is not `default`', async () => {
    await operatorBind('slack:sales:C1:5.000001', `specialist:${DEALS}`)
    await operatorBind('slack:C1:6.000001', `specialist:${CRM}`)
    const lines = formatConversations()
    expect(lines[0]).toStartWith(`slack:sales:C1:5.000001 (slack:C1) → ${DEALS}`)
    expect(lines[1]).toStartWith(`slack:C1:6.000001 (slack:C1) → ${CRM}`)
    expect(conversationRows().map(r => [r.conversation, r.place, r.target])).toEqual([['slack:sales:C1:5.000001', 'slack:C1', `specialist:${DEALS}`], ['slack:C1:6.000001', 'slack:C1', `specialist:${CRM}`]])
  })
})

describe('Slack is on when any app is declared', () => {
  test('a hydra.toml whose only app is not named `default` still gives sessions the conversation tools', () => {
    const only = `operator = "op"
[slack.apps.sales]
bot_token_env = "SALES_SLACK_BOT_TOKEN"
socket_token_env = "SALES_SLACK_APP_TOKEN"
[people.op]
addresses = ["slack:UOP"]
[specialists.${CRM}]
workdir = "/w/crm"
reachable_by = ["role:anyone"]
[[rules]]
place = "slack:C1"
target = "specialist:${CRM}"
`
    _setHydraConfigForTesting(hydra(only))
    expect(sessionCapabilities({ threadId: CRM_THREAD, capabilities: [], engine: 'claude' } as any).has('conversations')).toBe(true)
  })
})

describe('connecting one listener per app', () => {
  test('an app with no tokens is skipped, with an alert that names the key to fix, once', async () => {
    const told: [string, string][] = []
    const realSend = gateway.send
    ;(gateway as any).send = async (c: string, text: string) => { told.push([c, text]); return 'id' }
    try {
      await startSlackListener()
      await startSlackListener()
      await Bun.sleep(5)
      const said = told.filter(([, t]) => t.includes('is not connected: '))
      // Each app is told to the specialists it can reach, once: `sales` to `deals` (pinned to it), `default` to `crm` (unpinned).
      expect(said.filter(([, t]) => t.includes('sales is not connected') && t.includes('`bot_token_env` of sales (`[slack.apps.sales]`) names SALES_SLACK_BOT_TOKEN')).map(([c]) => c)).toEqual([DEALS_THREAD])
      expect(said.filter(([, t]) => t.includes('hydra is not connected') && t.includes('SLOPBOT_SLACK_BOT_TOKEN')).map(([c]) => c)).toEqual([CRM_THREAD])
    } finally { (gateway as any).send = realSend }
  })
})

describe('the store keeps an app’s conversations apart', () => {
  test('the same channel and thread through two apps are two entries, each unwatched on its own', () => {
    const w: ConversationTable = getConversationTable()
    w.bind('C1', '5.000001', DEALS, 'tool', 'sales')
    w.bind('C1', '5.000001', CRM, 'tool')
    expect(w.list()).toHaveLength(2)
    expect(w.unwatch('C1', '5.000001', 'sales')).toBe(true)
    expect(w.get('C1', '5.000001')?.specialist).toBe(CRM)
  })
})

describe('an alert about one app goes to the specialists that app can reach', () => {
  test('a pinned specialist is paged by its own app only; an unpinned one by the apps no one is pinned to; an app nobody uses pages no one', () => {
    const h = hydra(TOML)
    expect(slackSpecialistsOf(h, 'sales')).toEqual([DEALS])
    expect(slackSpecialistsOf(h, 'default')).toEqual([CRM])
    // A third app that every unpinned specialist is shut out of, and no one is pinned to: no specialist, so main hears it.
    const three = hydra(`${TOML}\n[slack.apps.ops]\nbot_token_env = "OPS_BOT"\nsocket_token_env = "OPS_APP"\n`)
    expect(slackSpecialistsOf(three, 'ops')).toEqual([CRM])
    const lone = hydra(`${BASE}\n[specialists.${CRM}]\nworkdir = "/w"\nreachable_by = ["role:anyone"]\n[[rules]]\nplace = "slack:C1"\ntarget = "specialist:${CRM}"\n[specialists.${DEALS}]\nworkdir = "/w"\nreachable_by = ["role:anyone"]\n[[rules]]\nplace = "slack:C2"\ntarget = "specialist:${DEALS}"\n`)
    // A lone `default` serves every specialist, as the alert always did.
    expect(slackSpecialistsOf(lone, 'default')).toEqual([CRM, DEALS])
    // A rule for one app pages that app’s target, not the other app’s.
    const ruled = hydra(`${TWO_APPS}\n[specialists.${CRM}]\nworkdir = "/w"\nreachable_by = ["role:anyone"]\n[[rules]]\nplace = "slack:C1"\ntarget = "specialist:${CRM}"\n[specialists.${DEALS}]\nworkdir = "/w"\npinned_to = ["app:sales"]\nreachable_by = ["role:anyone"]\n[[rules]]\napp = "app:sales"\ntarget = "specialist:${DEALS}"\n`)
    expect(slackSpecialistsOf(ruled, 'sales')).toEqual([DEALS])
    expect(slackSpecialistsOf(ruled, 'default')).toEqual([CRM])
  })

  test('health lists every declared app, off when it has no connection, with its tokens and connection', () => {
    configure()
    const h = slackConversationHealth()!
    expect(Object.keys(h.apps)).toEqual(['default', 'sales'])
    expect(h.apps.sales).toMatchObject({ state: 'off', connection: 'down' })
    expect(h.apps.sales.tokens).toMatchObject({ ok: false })
    expect(h.listener).toBeUndefined()
  })
})

describe('where a watcher alert lands, by app', () => {
  /** `gone`: threads whose posts fail, each with the error its post fails with. */
  const sendTo = async (app: string, text: string, say: () => void = () => getConversationTable().operatorTokenRefused(text, app), gone: Record<string, string> = {}): Promise<{ channels: string[]; logged: string }> => {
    const told: string[] = []
    const realSend = gateway.send
    const realWrite = process.stderr.write
    let logged = ''
    ;(gateway as any).send = async (c: string) => { if (gone[c]) throw new Error(gone[c]); told.push(c); return { id: 'id' } }
    process.stderr.write = ((s: string) => { logged += s; return true }) as any
    try {
      say()
      await Bun.sleep(5)
    } finally { (gateway as any).send = realSend; process.stderr.write = realWrite }
    return { channels: told, logged }
  }

  test('an app’s alert reaches the specialists that app serves: sales to deals, default to crm', async () => {
    expect((await sendTo('sales', 'a refusal')).channels).toEqual([DEALS_THREAD])
    expect((await sendTo('default', 'another refusal')).channels).toEqual([CRM_THREAD])
  })

  test('an app hydra.toml no longer declares is told to main only, never to every specialist', async () => {
    const r = await sendTo('ghost', 'a ghost refusal')
    expect(r.channels).not.toContain(CRM_THREAD)
    expect(r.channels).not.toContain(DEALS_THREAD)
  })

  test('when the specialists an app serves have no thread yet, main hears it, or it is logged: never dropped', async () => {
    rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true })
    _reloadSpecialists()
    const r = await sendTo('sales', 'a gap', () => getConversationTable().catchUpGap('C0NOWHERE', '1000.000001', '1900.000001', 200, 'sales'))
    expect(r.channels).not.toContain(CRM_THREAD)
    expect(r.channels.length > 0 || r.logged.includes('slack connector alert, logged only')).toBe(true)
  })

  describe('when its thread cannot be posted in', () => {
    const MAIN_CHANNEL = 'main-channel-1'
    const GONE = 'DiscordAPIError[10003]: Unknown Channel'
    // The table alerts once an hour for one kind of trouble: each test has an hour of its own.
    let hour = Date.now()
    beforeEach(() => { noteMainChannel(MAIN_CHANNEL); setSystemTime(hour += 2 * 60 * 60_000) })
    afterEach(() => { noteMainChannel(''); setSystemTime() })

    test.each([['a deleted thread', GONE], ['any other failed post', 'Missing Access']])('%s sends the alert to main', async (_, error) => {
      expect((await sendTo('sales', 'a refusal', undefined, { [DEALS_THREAD]: error })).channels).toEqual([MAIN_CHANNEL])
    })

    test('an alert addressed to one specialist falls back too', async () => {
      const drop = () => getConversationTable().catchUpGap('C1', '1000.000002', '1900.000002', 200, 'sales')
      expect((await sendTo('sales', '', drop, { [DEALS_THREAD]: GONE })).channels).toEqual([MAIN_CHANNEL])
    })

    test('one of two threads takes it: main gets no copy', async () => {
      const both = TOML.replace(`workdir = "/w/crm"\n`, `workdir = "/w/crm"\npinned_to = ["app:sales"]\n`).replace(`place = "slack:C1"\ntarget = "specialist:${CRM}"`, `place = "slack:C2"\ntarget = "specialist:${CRM}"`)
      configure(both)
      expect(slackSpecialistsOf(hydra(both), 'sales').sort()).toEqual([CRM, DEALS])
      expect((await sendTo('sales', 'one of two', undefined, { [DEALS_THREAD]: GONE })).channels).toEqual([CRM_THREAD])
    })

    test('no one has written to main since the daemon started: the default channel gets it', async () => {
      noteMainChannel('')
      const real = gateway.openDMChannel
      ;(gateway as any).openDMChannel = async () => 'operator-dm-1'
      try { await resolveDefaultChannel(['UOP']) } finally { (gateway as any).openDMChannel = real }
      expect(DEFAULT_SESSION_CHANNEL).not.toBe('')
      expect((await sendTo('sales', 'a refusal at boot', undefined, { [DEALS_THREAD]: GONE })).channels).toEqual([DEFAULT_SESSION_CHANNEL])
    })

    test("an alert that is main's own is tried there once", async () => {
      const w = getConversationTable()
      w.bind('C1', '8.000001', 'main', 'tool')
      const r = await sendTo('default', '', () => w.threadGone('C1', '8.000001', 'channel_not_found'), { [MAIN_CHANNEL]: GONE })
      expect(r.logged.split(`safeSend failed on chunk 1/1 for ${MAIN_CHANNEL}`)).toHaveLength(2)
      expect(r.logged).toContain('slack connector alert, logged only')
    })

    test('main cannot be posted in either: logged only, with the text', async () => {
      const r = await sendTo('sales', 'nowhere at all', undefined, { [DEALS_THREAD]: GONE, [MAIN_CHANNEL]: GONE })
      expect(r.channels).toEqual([])
      expect(r.logged).toMatch(/slack connector alert, logged only: .*Nowhere at all/)
    })

    test('an error on the way to the post is logged, never thrown at the listener', async () => {
      const real = gateway.isThreadId
      const broken = () => { (gateway as any).isThreadId = () => { throw new Error('gateway not ready') }; getConversationTable().operatorTokenRefused('a refusal', 'sales') }
      try {
        expect((await sendTo('sales', '', broken)).logged).toContain('an alert failed: Error: gateway not ready: ⚠️ A refusal')
      } finally { (gateway as any).isThreadId = real }
    })

    test("a notice in a deleted session thread is that session's own: main does not get it", async () => {
      const THREAD = '1500000000000000001'
      const w = getConversationTable()
      w.bind('C1', '7.000001', THREAD, 'tool')
      const r = await sendTo('default', '', () => w.threadGone('C1', '7.000001', 'thread_not_found'), { [THREAD]: GONE })
      expect(r.logged).toContain(`safeSend failed on chunk 1/1 for ${THREAD}`)
      expect(r.channels).toEqual([])
    })
  })
})
