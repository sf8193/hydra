import * as discord from 'discord.js'
// A session proposes a hydra.toml change; only an operator's click writes it, exactly as shown, and only onto the file it was shown against.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { _setHydraConfigForTesting, hydraConfigPath, startHydraConfig, stopHydraConfig } from '../../infra/hydra-config.js'
import { testLoadEnv } from '../../config/__tests__/load-env.js'
import { _clearProposalsForTesting, CITES_MAX, CONFIG_CHANGES_LOG, CONFIG_PROPOSALS_FILE, loadConfigProposals, MAX_DIFF_BYTES, MAX_PENDING, MAX_PENDING_PER_PROPOSER, onConfigClick, PROPOSAL_TTL_MS, proposeConfigChange, summaryFiles, voidProposal, type ProposeDeps } from '../../app/config-proposals.js'
import { handleCLIRequest, NO_TOKEN_PROPOSER } from '../../app/cli-handler.js'
import type { ButtonClick, ButtonDef, SentMessage } from '../../gateways/gateway.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { sessionTokenHash } from '../../sessions/cli-caller.js'
import { withFakeTmux } from './fake-tmux.js'
import { DiscordGateway } from '../../gateways/discord.js'
import { SlackGateway } from '../../gateways/slack.js'
import { notifyOperator } from '../../sessions/access.js'
import { slackMessageEdited } from '../../gateways/slack-buttons.js'
import { ENV_FILE_MAX } from '../../config/change-summary.js'
import { DECISIONS_LOG, unreviewedMisses } from '../../infra/decision-log.js'
import { approveRules, RULES_APPROVED, rulesApproval } from '../../infra/rules-approval.js'

// The suite runs as the discord platform. Two addresses on the operator, as Dan's and Tania's are; 300 is someone else.
const BASE = '# mine\noperator = "op"\n[people.op]\naddresses = ["discord:100", "discord:200"]\n'
const WITH_GUEST = BASE + '\n[people.guest]\naddresses = ["discord:300"]\n'
const NOW = 1_800_000_000_000

const posts: Array<{ text: string; buttons: ButtonDef[]; file?: { name: string; data: Buffer } }> = []
const told: Array<[string, string]> = []
const tell = async (thread: string, text: string) => { told.push([thread, text]); return undefined }
/** Each card closed outside a click: the message and the text it was given. */
const closed: Array<{ m: SentMessage; text: string }> = []
// A proposal reaches both operator addresses: one card each.
const deps = (over: Partial<ProposeDeps> = {}): ProposeDeps => ({
  notify: async (text, buttons, file) => { posts.push({ text, buttons, ...(file && { file }) }); return [{ id: `card-${posts.length}`, channelId: 'dm-100' }, { id: `card-${posts.length}`, channelId: 'dm-200' }] },
  close: async (m, text) => { closed.push({ m, text }) },
  attaches: true, now: NOW, maxMessage: 2000, stateDir: STATE_DIR, ...over,
})
const click = (userId: string, customId: string) => {
  const out = { responded: [] as string[], cleared: [] as string[] }
  const c: ButtonClick = { userId, customId, messageContent: posts.at(-1)?.text ?? '', edited: async () => false, respond: async t => { out.responded.push(t) }, clearButtons: async t => { out.cleared.push(t) } }
  return { c, out }
}
const approve = (id: string) => `cfgprop:approve:${id}`
const reject = (id: string) => `cfgprop:reject:${id}`
const toml = () => readFileSync(hydraConfigPath(), 'utf8')
const records = () => existsSync(join(STATE_DIR, CONFIG_CHANGES_LOG)) ? readFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
const backups = () => readdirSync(STATE_DIR).filter(f => f.startsWith('hydra.toml.bak-'))

beforeEach(() => {
  posts.length = 0
  closed.length = 0
  told.length = 0
  _clearProposalsForTesting()
  writeFileSync(hydraConfigPath(), BASE)
  startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [] }), isDir: () => true } })
})
afterEach(() => {
  _setHydraConfigForTesting(undefined); stopHydraConfig()
  for (const f of [hydraConfigPath(), join(STATE_DIR, CONFIG_CHANGES_LOG), join(STATE_DIR, CONFIG_PROPOSALS_FILE), ...backups().map(b => join(STATE_DIR, b))]) rmSync(f, { force: true })
})

const propose = async (text = WITH_GUEST, why = 'let the guest in', d = deps()) => {
  const r = await proposeConfigChange({ by: 'wren', session: 'sess-wren', thread: 'th-wren', why, text }, d)
  if (!r.ok) throw new Error(r.error)
  return r.id
}

describe('a proposal', () => {
  test('characters that do not show are written out in the diff, and Approve writes the characters themselves', async () => {
    // The operator would read one thing where the file holds an override that reverses it, and a zero-width space.
    const sly = WITH_GUEST + '# guest leaves on \u202E003\u200B\n'
    const id = await propose(sly)
    expect(posts[0].text).toContain('+# guest leaves on \\u{202E}003\\u{200B}')
    expect(posts[0].text).not.toMatch(/[\u202E\u200B]003/)
    expect(posts[0].text).toContain('⚠️ The lines above hold characters that do not show')
    await onConfigClick(click('100', approve(id)).c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(sly)
  })

  test('a diff with only characters that show carries no warning', async () => {
    await propose()
    expect(posts[0].text).not.toContain('do not show')
  })

  test("reaches the operator as hydra's own diff, with who, why, Approve and Reject; nothing is written", async () => {
    const id = await propose()
    expect(posts).toHaveLength(1)
    expect(posts[0].text).toContain(`by \`wren\` (\`${id}\`)`)
    expect(posts[0].text).toContain("Why, in the proposer's words: `let the guest in`")
    expect(posts[0].text).toContain('```diff\n@@ line 4 @@\n')
    expect(posts[0].text).toContain('\n+[people.guest]\n+addresses = ["discord:300"]\n')
    expect(posts[0].buttons.map(b => b.id)).toEqual([approve(id), reject(id)])
    expect(toml()).toBe(BASE)
    expect(records().map(r => [r.event, r.by])).toEqual([['proposed', 'wren']])
  })

  test('is refused without a why, when it would not load, when it changes nothing, when it is too long to show whole, and past the waiting limit', async () => {
    const no = async (text: string, why: string, d = deps()) => { const r = await proposeConfigChange({ by: 'wren', why, text }, d); return r.ok ? 'ok' : r.error }
    expect(await no(WITH_GUEST, '  ')).toStartWith('--why is required')
    expect(await no(BASE + '[people.guest]\naddresses = 3\n', 'x')).toStartWith("the proposed hydra.toml wouldn't load")
    expect(await no(BASE + 'operator = [\n', 'x')).toStartWith("the proposed hydra.toml wouldn't load")
    expect(await no(BASE, 'x')).toStartWith('the proposed file is the same')
    const long = BASE + Array.from({ length: 60 }, (_, i) => `[people.p${i}]\naddresses = ["discord:${1000 + i}"]`).join('\n') + '\n'
    expect(await no(long, 'x')).toContain('the operator must see all of it before approving')
    expect(await no(WITH_GUEST, 'x', deps({ notify: async () => undefined }))).toStartWith('the proposal could not be sent')
    for (let i = 0; i < MAX_PENDING; i++) expect((await proposeConfigChange({ by: `s${i}`, why: 'x', text: WITH_GUEST + `# ${i}\n` }, deps())).ok).toBe(true)
    expect(await no(WITH_GUEST, 'x')).toContain(`${MAX_PENDING} proposals are already waiting`)
    expect(posts).toHaveLength(MAX_PENDING)
  })

  test('from a session hydra cannot identify is refused; with no session token it is labelled unverified, never as the operator, and held to one proposer\'s limit', async () => {
    const unverified = await handleCLIRequest({ type: 'cli', command: 'config-propose', id: 'r1', params: { text: WITH_GUEST, why: 'x' }, caller: { inSession: true } })
    expect(unverified.ok).toBe(false)
    expect(unverified.error).toStartWith("nothing was proposed: hydra can't tell which session is asking")
    expect(posts).toHaveLength(0)
    // No hydra session variables: the operator's shell, or a session that cleared them (`env -i`). It goes to each operator address
    // with the buttons, labelled as neither, and every such caller counts as one proposer.
    const dms: Array<[string, string, ButtonDef[] | undefined]> = []
    const spy = spyOn(gateway, 'sendDM').mockImplementation((async (u: string, t: string, b?: ButtonDef[]) => { dms.push([u, t, b]); return { id: 'm', channelId: `dm-${u}` } }) as any)
    try {
      const shell = await handleCLIRequest({ type: 'cli', command: 'config-propose', id: 'r2', params: { text: WITH_GUEST, why: 'x' } })
      expect(shell.ok).toBe(true)
      expect(dms.map(([u]) => u)).toEqual(['100', '200'])
      expect(dms[0][1]).toContain(`by \`${NO_TOKEN_PROPOSER}\``)
      expect(dms[0][1]).not.toContain("operator's shell")
      expect(dms[0][2]?.map(b => b.label)).toEqual(['Approve', 'Reject'])
      for (let i = 1; i < MAX_PENDING_PER_PROPOSER; i++) expect((await handleCLIRequest({ type: 'cli', command: 'config-propose', id: `r2-${i}`, params: { text: WITH_GUEST + `# ${i}\n`, why: 'x' } })).ok).toBe(true)
      const over = await handleCLIRequest({ type: 'cli', command: 'config-propose', id: 'r2-over', params: { text: WITH_GUEST + '# over\n', why: 'x' } })
      expect(over.error).toContain(`${MAX_PENDING_PER_PROPOSER} of your proposals are already waiting`)
    } finally { spy.mockRestore() }
  })
})

test("a session's proposal names it, and the session's thread hears the outcome", async () => {
  const tmux = withFakeTmux()
  const info = { sessionId: 'sess-cfgprop', topic: 't', threadId: 'th-cfgprop', createdAt: Date.now(), lastActive: Date.now(), tmuxName: 'pine', listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' } as SessionInfo
  info.sessionTokenHash = sessionTokenHash('tok-cfgprop')
  registry.set(info.sessionId, info); registry.setThread(info.threadId, info.sessionId); tmux.alive('pine')
  const dms: string[] = []
  const spy = spyOn(gateway, 'sendDM').mockImplementation((async (_u: string, t: string) => { dms.push(t); return { id: 'm', channelId: 'dm' } }) as any)
  try {
    const r = await handleCLIRequest({ type: 'cli', command: 'config-propose', id: 'r3', params: { text: WITH_GUEST, why: 'x' }, caller: { token: 'tok-cfgprop' } })
    expect(r.ok).toBe(true)
    expect(dms[0]).toContain('by `pine`')
    const id = (r.data as { id: string }).id
    posts.push({ text: dms[0], buttons: [] })
    const { c } = click('100', approve(id))
    await onConfigClick(c, Date.now(), STATE_DIR, tell)
    expect(told.map(([t]) => t)).toEqual(['th-cfgprop'])
  } finally { spy.mockRestore(); registry.delete(info.sessionId); registry.deleteThread(info.threadId); tmux.restore() }
})

test(`one proposer may have ${MAX_PENDING_PER_PROPOSER} waiting at once; another proposer is not held back by them`, async () => {
  for (let i = 0; i < MAX_PENDING_PER_PROPOSER; i++) await propose(WITH_GUEST + `# ${i}\n`)
  const more = await proposeConfigChange({ by: 'wren', why: 'x', text: WITH_GUEST + '# more\n' }, deps())
  expect(more.ok ? 'ok' : more.error).toStartWith(`${MAX_PENDING_PER_PROPOSER} of your proposals are already waiting`)
  expect((await proposeConfigChange({ by: 'pine', why: 'x', text: WITH_GUEST + '# pine\n' }, deps())).ok).toBe(true)
})

describe('a void', () => {
  test('by its proposer takes the buttons off every card, says so, logs it and writes nothing; it frees a place in its limit', async () => {
    const id = await propose()
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id }, deps())).toEqual({ ok: true, closed: 2, cards: 2 })
    expect(closed.map(c => c.m)).toEqual([{ id: 'card-1', channelId: 'dm-100' }, { id: 'card-1', channelId: 'dm-200' }])
    for (const c of closed) expect(c.text).toBe(`${posts[0].text}\n🚫 Voided by its proposer. Nothing was written.`)
    expect(records().map(r => [r.event, r.id, r.by])).toEqual([['proposed', id, 'wren'], ['voided', id, 'wren']])
    expect(toml()).toBe(BASE)
    expect(told).toEqual([])
    // A click on a card whose edit did not land finds nothing waiting.
    const { c, out } = click('100', approve(id))
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(out.responded[0]).toContain('its proposer voided it')
    expect(toml()).toBe(BASE)
    for (let i = 0; i < MAX_PENDING_PER_PROPOSER; i++) await propose(WITH_GUEST + `# ${i}\n`)
  })

  test('by another session is refused, and the proposal still waits for the operator', async () => {
    const id = await propose()
    expect(await voidProposal({ session: 'sess-pine', by: 'pine', id }, deps())).toEqual({ ok: false, error: `proposal ${id} is wren's; only the session that proposed it can void it` })
    expect(closed).toEqual([])
    expect(records().map(r => r.event)).toEqual(['proposed'])
    await onConfigClick(click('100', approve(id)).c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
  })

  test('of an id never proposed, or one already decided or voided, is refused with how it ended', async () => {
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: '0123456789' }, deps())).toMatchObject({ ok: false, error: expect.stringMatching(/^no proposal 0123456789 was made/) })
    const rejected = await propose()
    await onConfigClick(click('100', reject(rejected)).c, NOW, STATE_DIR, tell)
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: rejected }, deps())).toEqual({ ok: false, error: `proposal ${rejected} is no longer waiting: the operator rejected it` })
    const applied = await propose()
    await onConfigClick(click('100', approve(applied)).c, NOW, STATE_DIR, tell)
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: applied }, deps())).toEqual({ ok: false, error: `proposal ${applied} is no longer waiting: the operator approved it and it was applied` })
    const twice = await propose(WITH_GUEST + '# again\n')
    await voidProposal({ session: 'sess-wren', by: 'wren', id: twice }, deps())
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: twice }, deps())).toEqual({ ok: false, error: `proposal ${twice} is no longer waiting: its proposer voided it` })
    const expired = await propose(WITH_GUEST + '# late\n')
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: expired }, deps({ now: NOW + PROPOSAL_TTL_MS + 1 }))).toEqual({ ok: false, error: `proposal ${expired} is no longer waiting: it expired` })
    expect(closed).toHaveLength(2)   // only the one void that took
  })

  test('--replaces voids the old one once the new one has reached the operator, and does not count it against the limit', async () => {
    const ids: string[] = []
    for (let i = 0; i < MAX_PENDING_PER_PROPOSER; i++) ids.push(await propose(WITH_GUEST + `# ${i}\n`))
    const r = await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'better', text: WITH_GUEST + '# better\n', replaces: ids[0] }, deps())
    if (!r.ok) throw new Error(r.error)
    expect(r.replaced).toBe(ids[0])
    expect(closed.map(c => c.m.id)).toEqual([`card-1`, `card-1`])
    expect(closed[0].text).toEndWith(`\n🚫 Voided by its proposer, replaced by \`${r.id}\`. Nothing was written.`)
    expect(records().slice(-2).map(e => [e.event, e.id, e.replaces ?? e.replacedBy])).toEqual([['proposed', r.id, ids[0]], ['voided', ids[0], r.id]])
  })

  test('--replaces naming another session\'s proposal, or one not waiting, sends nothing; a new one that is refused leaves the old one waiting', async () => {
    const pines = (await proposeConfigChange({ by: 'pine', session: 'sess-pine', why: 'x', text: WITH_GUEST + '# pine\n' }, deps()))
    if (!pines.ok) throw new Error(pines.error)
    const before = posts.length
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'x', text: WITH_GUEST, replaces: pines.id }, deps())).toEqual({ ok: false, error: `--replaces: proposal ${pines.id} is pine's; only the session that proposed it can void it` })
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'x', text: WITH_GUEST, replaces: '0123456789' }, deps())).toMatchObject({ ok: false, error: expect.stringMatching(/^--replaces: no proposal 0123456789 was made/) })
    expect(posts.length).toBe(before)
    const old = await propose()
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'x', text: 'not = [toml', replaces: old }, deps())).toMatchObject({ ok: false })
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'x', text: WITH_GUEST + '# b\n', replaces: old }, deps({ notify: async () => undefined }))).toEqual({ ok: false, error: `the proposal could not be sent to the operator; nothing is waiting, and ${old} still is` })
    expect(closed).toEqual([])
    await onConfigClick(click('100', approve(old)).c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
  })
})

describe('a void, at its edges', () => {
  test('a later session that took the same name is not the proposer: ownership is the session, not its name', async () => {
    const id = await propose()
    expect(await voidProposal({ session: 'sess-wren-next', by: 'wren', id }, deps())).toEqual({ ok: false, error: `proposal ${id} was made by an earlier session named wren, not this one; only the session that made a proposal can void it, so only the operator can end this one, with Reject` })
    expect(closed).toEqual([])
  })

  test('a proposal made with no session token can be ended only by the operator', async () => {
    const r = await proposeConfigChange({ by: 'unverified: no session token', why: 'x', text: WITH_GUEST }, deps())
    if (!r.ok) throw new Error(r.error)
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: r.id }, deps())).toEqual({ ok: false, error: `proposal ${r.id} was made with no session token, so no session can void it; only the operator can end it, with Reject` })
  })

  test('one the operator decided before its last card was sent is refused as decided, though its proposed line comes after', async () => {
    let id = ''
    const early = deps({ notify: async (text, buttons) => {
      posts.push({ text, buttons }); id = buttons[1].id.split(':')[2]
      await onConfigClick(click('100', reject(id)).c, NOW, STATE_DIR, tell)
      return [{ id: 'card', channelId: 'dm-100' }]
    } })
    await propose(WITH_GUEST, 'x', early)
    expect(records().map(e => e.event)).toEqual(['rejected', 'proposed'])
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id }, deps())).toEqual({ ok: false, error: `proposal ${id} is no longer waiting: the operator rejected it` })
  })

  test('a card whose edit fails is counted, and the void still stands', async () => {
    const id = await propose()
    const r = await voidProposal({ session: 'sess-wren', by: 'wren', id }, deps({ close: async m => { if (m.channelId === 'dm-200') throw new Error('gone'); closed.push({ m, text: '' }) } }))
    expect(r).toEqual({ ok: true, closed: 1, cards: 2 })
    expect(records().map(e => e.event)).toEqual(['proposed', 'voided'])
  })

  test('two --replaces of one proposal at once: the second is refused while the first is sent', async () => {
    const old = await propose()
    let release!: () => void
    const slow = deps({ notify: async (text, buttons) => { posts.push({ text, buttons }); await new Promise<void>(r => { release = r }); return [{ id: 'slow', channelId: 'dm-100' }] } })
    const first = proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'a', text: WITH_GUEST + '# a\n', replaces: old }, slow)
    await Promise.resolve()
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'b', text: WITH_GUEST + '# b\n', replaces: old }, deps())).toEqual({ ok: false, error: `--replaces: proposal ${old} is already being replaced by another proposal of yours` })
    release()
    expect(await first).toMatchObject({ ok: true, replaced: old })
    // Released once the first is done: the old one is gone, so a third is told how it ended.
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'c', text: WITH_GUEST + '# c\n', replaces: old }, deps())).toEqual({ ok: false, error: `--replaces: proposal ${old} is no longer waiting: its proposer voided it` })
  })

  test('an old proposal the operator decides while its replacement is sent stays decided, and the proposer is told', async () => {
    const old = await propose()
    const racing = deps({ notify: async (text, buttons) => { posts.push({ text, buttons }); await onConfigClick(click('100', reject(old)).c, NOW, STATE_DIR, tell); return [{ id: 'new', channelId: 'dm-100' }] } })
    const r = await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'b', text: WITH_GUEST + '# b\n', replaces: old }, racing)
    expect(r).toMatchObject({ ok: true, notReplaced: `proposal ${old} is no longer waiting: the operator rejected it` })
    expect('replaced' in r).toBe(false)
    expect(closed).toEqual([])
    expect(records().map(e => [e.event, e.replaces])).toEqual([['proposed', undefined], ['rejected', undefined], ['proposed', undefined]])
  })
})

describe('hydra config void, through the CLI handler', () => {
  test('a session voids its own proposal by its token; the shell with no token, and another session, are refused', async () => {
    const tmux = withFakeTmux()
    const mk = (name: string) => {
      const info = { sessionId: `sess-${name}`, topic: 't', threadId: `th-${name}`, createdAt: Date.now(), lastActive: Date.now(), tmuxName: name, listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' } as SessionInfo
      info.sessionTokenHash = sessionTokenHash(`tok-${name}`)
      registry.set(info.sessionId, info); registry.setThread(info.threadId, info.sessionId); tmux.alive(name)
      return info
    }
    const a = mk('pine'), b = mk('fern')
    const edits: Array<[string, string, string]> = []
    const dm = spyOn(gateway, 'sendDM').mockImplementation((async (u: string) => ({ id: `card-${u}`, channelId: `dm-${u}` })) as any)
    const ed = spyOn(gateway, 'edit').mockImplementation((async (ch: string, id: string, text: string) => { edits.push([ch, id, text]); return id }) as any)
    try {
      const r = await handleCLIRequest({ type: 'cli', command: 'config-propose', id: 'p1', params: { text: WITH_GUEST, why: 'x' }, caller: { token: 'tok-pine' } })
      const id = (r.data as { id: string }).id
      const no = async (caller?: { token: string }) => {
        const w = await handleCLIRequest({ type: 'cli', command: 'config-void', id: 'w', params: { id }, ...(caller && { caller }) })
        return w.ok ? 'ok' : w.error
      }
      expect(await no()).toStartWith('nothing was voided: only the session that proposed a change can void it')
      expect(await no({ token: 'tok-fern' })).toBe(`nothing was voided: proposal ${id} is pine's; only the session that proposed it can void it`)
      expect(edits).toEqual([])
      expect(await no({ token: 'tok-pine' })).toBe('ok')
      expect(edits.map(([ch, mid]) => [ch, mid])).toEqual([['dm-100', 'card-100'], ['dm-200', 'card-200']])
      expect(edits[0][2]).toEndWith('🚫 Voided by its proposer. Nothing was written.')
      expect(ed.mock.calls[0][3]).toEqual({ clearButtons: true })
      // --replaces needs a proven proposer too.
      const shell = await handleCLIRequest({ type: 'cli', command: 'config-propose', id: 'p2', params: { text: WITH_GUEST, why: 'x', replaces: id } })
      expect(shell.ok ? 'ok' : shell.error).toStartWith('nothing was proposed: only the session that proposed a change can void it')
    } finally {
      dm.mockRestore(); ed.mockRestore()
      for (const s of [a, b]) { registry.delete(s.sessionId); registry.deleteThread(s.threadId) }
      tmux.restore()
    }
  })
})

describe('the click', () => {
  test("of someone who is not the operator does nothing but say so, even with the proposal's own button", async () => {
    const id = await propose()
    const { c, out } = click('300', approve(id))
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(out.responded).toEqual(["Not authorized: only hydra.toml's operator can approve or reject a change to it."])
    expect(told).toEqual([])
    expect(out.cleared).toEqual([])
    expect(toml()).toBe(BASE)
    // Still waiting: the operator can approve it after.
    const ok = click('200', approve(id))
    await onConfigClick(ok.c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
  })

  test('of the operator on Approve writes exactly the proposed file after backing up the old one, and the message keeps its diff with the outcome', async () => {
    const id = await propose()
    const { c, out } = click('100', approve(id))
    await onConfigClick(c, NOW + 60_000, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
    expect(backups()).toHaveLength(1)
    expect(readFileSync(join(STATE_DIR, backups()[0]), 'utf8')).toBe(BASE)
    expect(out.cleared).toHaveLength(1)
    expect(out.cleared[0]).toStartWith(posts[0].text)
    expect(out.cleared[0]).toContain(`✅ Applied, approved by <@100>. Backup: \`${join(STATE_DIR, backups()[0])}\``)
    expect(told).toEqual([['th-wren', `Your hydra.toml proposal \`${id}\` (let the guest in): approved by the operator and applied; hydra.toml is reloaded.`]])
    expect(records().at(-1)).toMatchObject({ event: 'applied', id, by: 'wren', why: 'let the guest in', decidedBy: '100', backup: join(STATE_DIR, backups()[0]) })
    // The other operator's copy of the message: decided already.
    const late = click('200', approve(id))
    await onConfigClick(late.c, NOW + 61_000, STATE_DIR, tell)
    expect(late.out.responded[0]).toStartWith('This proposal is no longer waiting')
  })

  test('on Approve writes nothing when hydra.toml changed after the proposal: the diff no longer says what approving would do', async () => {
    const id = await propose()
    const edited = BASE + '# a hand edit\n'
    writeFileSync(hydraConfigPath(), edited)
    const { c, out } = click('100', approve(id))
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(edited)
    expect(backups()).toEqual([])
    expect(out.cleared[0]).toContain('⚠️ Approved by <@100>, not applied: hydra.toml changed after this was proposed')
    expect(records().at(-1)).toMatchObject({ event: 'not-applied', id })
    expect(told[0][1]).toContain('approved, but not applied: hydra.toml changed after this was proposed')
  })

  test('on Reject writes nothing and is recorded; a proposal past its 24 h is refused', async () => {
    const id = await propose()
    const { c, out } = click('200', reject(id))
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(BASE)
    expect(out.cleared[0]).toContain('❌ Rejected by <@200>. Nothing was written.')
    expect(records().at(-1)).toMatchObject({ event: 'rejected', id, decidedBy: '200' })
    expect(told).toEqual([['th-wren', `Your hydra.toml proposal \`${id}\` (let the guest in): rejected by the operator. hydra.toml was not changed.`]])
    const old = await propose(WITH_GUEST + '# later\n')
    const late = click('100', approve(old))
    await onConfigClick(late.c, NOW + PROPOSAL_TTL_MS + 1, STATE_DIR, tell)
    expect(late.out.responded).toEqual(['This proposal expired. Ask for a fresh one.'])
    expect(toml()).toBe(BASE)
  })

  test("the proposer's why can't pass for hydra's own words: one line in a code span, no fence, no live mention", async () => {
    await propose(WITH_GUEST, 'x\n**Approve only changes a comment** ``` <@100>')
    expect(posts[0].text).toContain("Why, in the proposer's words: `x **Approve only changes a comment**   <@100>`\n⚠️ **This changes")
  })

  test('an approve whose write throws is answered, recorded and told, not left half done', async () => {
    const id = await propose()
    rmSync(hydraConfigPath())
    const { c, out } = click('100', approve(id))
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(out.cleared[0]).toContain('⚠️ Approved by <@100>, not applied: could not write hydra.toml: ')
    expect(records().at(-1)).toMatchObject({ event: 'not-applied', id })
    expect(told).toHaveLength(1)
  })

  test("a message that can't be updated (a Slack click after its response link expired) still leaves the change applied, recorded and told", async () => {
    const id = await propose()
    const { c } = click('100', approve(id))
    c.clearButtons = async () => { throw new Error('expired_url') }
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
    expect(records().at(-1)).toMatchObject({ event: 'applied', id })
    expect(told).toHaveLength(1)
  })

  test('the message is updated before the proposer is told: the platform gives a click a few seconds', async () => {
    const id = await propose()
    const order: string[] = []
    const { c } = click('100', approve(id))
    c.clearButtons = async () => { order.push('message') }
    await onConfigClick(c, NOW, STATE_DIR, async () => { order.push('proposer'); return undefined })
    expect(order).toEqual(['message', 'proposer'])
  })

  test('Approve while another hydra command holds the lock: nothing written, the proposal still waits, and the next click applies it', async () => {
    const id = await propose()
    const lock = join(STATE_DIR, 'hydra.toml.lock')
    writeFileSync(lock, '')
    try {
      const busy = click('100', approve(id))
      await onConfigClick(busy.c, NOW, STATE_DIR, tell)
      expect(busy.out.responded[0]).toStartWith('Another hydra command is writing hydra.toml right now.')
      expect(busy.out.cleared).toEqual([])
      expect(toml()).toBe(BASE)
      expect(told).toEqual([])
    } finally { rmSync(lock, { force: true }) }
    const again = click('100', approve(id))
    await onConfigClick(again.c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
  })

  test("a diff line holding ``` can't end the message's code block early", async () => {
    await propose(BASE + '# see ```this```\n')
    const block = posts[0].text.slice(posts[0].text.indexOf('```diff\n') + 8)
    expect(block.indexOf('```')).toBe(block.lastIndexOf('```'))
  })
})

describe('what a proposal means, above its diff', () => {
  const OPS = (body: string) => WITH_GUEST.replace('addresses = ["discord:300"]\n', 'addresses = ["discord:300"]\nroles = ["guests"]\n') +
    `[specialists.ops]\nworkdir = "/h/ops"\n${body}reachable_by = ["role:guests"]\n[[rules]]\nplace = "discord:#ops"\ntarget = "specialist:ops"\n`
  const CONFINED = OPS('kickoff = "hello"\ncan_only_write_to = "workdir"\ncannot_read = ["/h/secret"]\n')
  // The confinement lines stay in the file, inside a kickoff string that now swallows them: the text diff shows them as context.
  const SWALLOWED = OPS('kickoff = """hello\ncan_only_write_to = "workdir"\ncannot_read = ["/h/secret"]\n"""\n')
  const before = (text: string) => text.slice(0, text.indexOf('```diff'))

  test('a kickoff string that swallows a specialist\'s confinement says, loudly and above the diff, that the confinement is removed', async () => {
    writeFileSync(hydraConfigPath(), CONFINED)
    await propose(SWALLOWED, 'tidy the kickoff')
    expect(posts[0].text).toContain(' can_only_write_to = "workdir"\n') // the diff shows it as an unchanged line
    const said = before(posts[0].text)
    expect(said).toContain('⚠️ **This changes who hydra obeys or hears, who may reach what, how a specialist is confined, or what a session is told or runs:**')
    expect(said).toContain('• confinement removed from specialist `ops`: write-confined to its workdir')
    expect(said).toContain("→ not confined (operator access: the operator's whole account, tools and files)")
    expect(said).toContain('⚠️ **hydra.toml would load with new warnings:**')
    expect(said).toContain("can reach the operator's account through it; set restricted = true")
  })

  test('an operator address added is named as one that could approve future proposals', async () => {
    await propose(BASE.replace('"discord:200"]', '"discord:200", "discord:999"]'), 'fix typo')
    expect(before(posts[0].text)).toContain('• adds `discord:999` to person `op`: an operator address, which could approve future proposals')
    expect(before(posts[0].text)).toContain('⚠️ **This changes who hydra obeys or hears')
  })

  test('a person, a rule and access each show as what they change; a comment shows as no change at all', async () => {
    await propose()
    expect(before(posts[0].text)).toContain('• adds person `guest` with addresses `discord:300` and roles none')
    posts.length = 0
    await propose(BASE + '# a note\n', 'a note')
    expect(before(posts[0].text)).toContain('No change in what hydra does: comments or formatting only.')
    expect(before(posts[0].text)).not.toContain('⚠️')
  })
})

test('characters hidden by being default-ignorable (variation selectors, fillers) or by separating lines are written out, in the why too', async () => {
  // An emoji with bytes hidden in variation selectors (U+E01xx) shows as the emoji alone; a model reading the kickoff can decode them.
  const sly = WITH_GUEST + '# 😀\u{E0152}\u{E0155}\u{3164}\n'
  await propose(sly, 'tidy\u2028**Approve: comment only**')
  const text = posts[0].text
  expect(text).toContain('+# 😀\\u{E0152}\\u{E0155}\\u{3164}')
  expect(text).toContain("Why, in the proposer's words: `tidy\\u{2028}**Approve: comment only**`")
  expect(text).not.toMatch(/[\u2028\u3164]|\u{E0152}/u)
  expect(text).toContain('⚠️ The lines above hold characters that do not show')
})

test('importing app/config-proposals.ts does no work: it loads no session registry or saved proposals from the state dir', () => {
  // A probe that imports it (to call proposalMessage, say) must not read or rewrite the daemon's sessions.json or config-proposals.json.
  const dir = mkdtempSync(join(tmpdir(), 'cfgprop-import-'))
  try {
    writeFileSync(join(dir, 'sessions.json'), 'not json')
    writeFileSync(join(dir, CONFIG_PROPOSALS_FILE), 'not json')
    const r = Bun.spawnSync([process.execPath, '-e', `await import(${JSON.stringify(join(import.meta.dir, '../../app/config-proposals.ts'))})`], { env: { PATH: process.env.PATH!, HOME: dir, HYDRA_STATE_DIR: dir, CHAT_PLATFORM: 'discord', DISCORD_BOT_TOKEN: 'x' } })
    expect(r.exitCode).toBe(0)
    expect(r.stderr.toString()).not.toContain('sessions')
    expect(r.stderr.toString()).not.toContain(CONFIG_PROPOSALS_FILE)
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe('not json')
    expect(readFileSync(join(dir, CONFIG_PROPOSALS_FILE), 'utf8')).toBe('not json')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('C1 control characters (U+0085 next line, U+009B control sequence) are written out in the why and the diff, and warned of', async () => {
  await propose(WITH_GUEST + '# ok\u0085**Approve: safe**\u009B2J\n', 'tidy\u0085next\u009B2J')
  const text = posts[0].text
  expect(text).toContain("Why, in the proposer's words: `tidy\\u{85}next\\u{9B}2J`")
  expect(text).toContain('+# ok\\u{85}**Approve: safe**\\u{9B}2J')
  expect(text).not.toMatch(/[\u0080-\u009f]/)
  expect(text).toContain('⚠️ The lines above hold characters that do not show')
})

describe('an approve under a message edited after hydra posted it', () => {
  const clickOn = async (edited: ButtonClick['edited']) => {
    const id = await propose()
    const { c, out } = click('100', approve(id))
    if (edited) c.edited = edited; else delete c.edited
    await onConfigClick(c, NOW, STATE_DIR, tell)
    return out
  }

  test('is refused, and nothing is written', async () => {
    const out = await clickOn(async () => true)
    expect(out.responded[0]).toStartWith('This message was edited after hydra posted it')
    expect(toml()).toBe(BASE)
  })

  test("is refused when the gateway can't tell, or the platform can't say", async () => {
    expect((await clickOn(undefined)).responded[0]).toStartWith("hydra can't tell whether this message was edited")
    _clearProposalsForTesting(); posts.length = 0
    expect((await clickOn(async () => undefined)).responded[0]).toStartWith("hydra can't tell whether this message was edited")
    expect(toml()).toBe(BASE)
  })

  test('not edited: applied; a reject needs no answer about edits', async () => {
    expect((await clickOn(async () => false)).cleared[0]).toContain('✅ Applied')
    expect(toml()).toBe(WITH_GUEST)
    writeFileSync(hydraConfigPath(), BASE); _clearProposalsForTesting(); posts.length = 0
    const id = await propose()
    const { c, out } = click('100', reject(id)); delete c.edited
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(out.cleared[0]).toContain('❌ Rejected')
  })
})

describe("through each gateway's own click: an edited proposal message is refused, an unedited one applied", () => {
  /** A Discord button interaction on the proposal's DM, as discord.js hands it to the gateway. */
  const discordClick = (customId: string, text: string, editedTimestamp: number | null) => {
    const g = new DiscordGateway()
    let got: ButtonClick | undefined
    g.onButtonClick(c => { got = c })
    const said: string[] = []
    ;(g as any).handleInteraction({
      isButton: () => true, channelId: 'D1', channel: { isThread: () => false, isDMBased: () => true, parentId: null },
      user: { id: '100' }, customId, message: { content: text, editedTimestamp },
      update: async (p: { content: string }) => { said.push(p.content) }, reply: async (p: { content: string }) => { said.push(p.content) },
    })
    return { click: got!, said }
  }

  test('Discord: edited → refused; not edited → applied', async () => {
    const id = await propose()
    const edited = discordClick(approve(id), posts[0].text, 1_800_000_000_000)
    await onConfigClick(edited.click, NOW, STATE_DIR, tell)
    expect(edited.said[0]).toStartWith('This message was edited after hydra posted it')
    expect(toml()).toBe(BASE)
    const plain = discordClick(approve(id), posts[0].text, null)
    await onConfigClick(plain.click, NOW, STATE_DIR, tell)
    expect(plain.said[0]).toContain('✅ Applied')
    expect(toml()).toBe(WITH_GUEST)
  })

  test("Slack: a payload whose message is marked edited → refused; one without the mark → applied; none in the payload is read by its ts", async () => {
    const reader = (edited: boolean) => ({ conversations: { replies: async (a: { ts: string }) => ({ messages: [{ ts: a.ts, ...(edited ? { edited: { user: 'U1', ts: '2' } } : {}) }] }) } })
    const id = await propose()
    const slackClick = (body: Parameters<typeof slackMessageEdited>[0], edited = false) => { const k = click('100', approve(id)); k.c.edited = () => slackMessageEdited(body, reader(edited)); return k }
    const marked = slackClick({ message: { ts: '1.0', edited: { user: 'U9', ts: '1.5' } } })
    await onConfigClick(marked.c, NOW, STATE_DIR, tell)
    expect(marked.out.responded[0]).toStartWith('This message was edited after hydra posted it')
    const readBack = slackClick({ container: { channel_id: 'D1', message_ts: '1.0' } }, true)
    await onConfigClick(readBack.c, NOW, STATE_DIR, tell)
    expect(readBack.out.responded[0]).toStartWith('This message was edited after hydra posted it')
    expect(toml()).toBe(BASE)
    const plain = slackClick({ message: { ts: '1.0' } })
    await onConfigClick(plain.c, NOW, STATE_DIR, tell)
    expect(plain.out.cleared[0]).toContain('✅ Applied')
    expect(toml()).toBe(WITH_GUEST)
  })
})

test("an env file's lines are counted only when it is a regular file under the limit: a FIFO (which would block a read), a directory, a link and a large file are refused, unread", () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfgprop-env-'))
  try {
    const at = (n: string) => join(dir, n)
    writeFileSync(at('ok.env'), 'A_NAME=1\n')
    writeFileSync(at('big.env'), 'X'.repeat(ENV_FILE_MAX + 1))
    mkdirSync(at('dir.env'))
    symlinkSync(at('ok.env'), at('link.env'))
    expect(Bun.spawnSync(['mkfifo', at('fifo.env')]).exitCode).toBe(0)
    const read = summaryFiles(dir).lines
    expect(read(at('ok.env'))).toBe(1)
    expect(read(at('fifo.env'))).toEqual({ refused: 'not a regular file' })
    expect(read(at('dir.env'))).toEqual({ refused: 'not a regular file' })
    expect(read(at('link.env'))).toEqual({ refused: 'a symbolic link, not a regular file' })
    expect(read(at('big.env'))).toEqual({ refused: `too large (${ENV_FILE_MAX + 1} bytes; lines are counted in at most ${ENV_FILE_MAX} bytes)` })
    expect(read(at('missing.env'))).toBeUndefined()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("no byte of an env file's content reaches the operator's message or the change log: a padded base32 seed, a quoted multi-line value", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfgprop-probe-'))
  try {
    writeFileSync(join(dir, 'probe.env'), 'TOTP_SEED=JBSWY3DPEHPK3PXP====\nJBSWY3DPEHPK3PXP====\nQKEY="alphazq\nHIDDEN_LOOKING_NAME=x\nomegazq"\n')
    await propose(BASE + `[specialists.ops]\nworkdir = "${dir}"\nrestricted = true\nenv_file = "probe.env"\n`, 'give ops its env')
    const seen = posts.map(p => p.text).join('\n') + '\n' + readFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), 'utf8')
    expect(seen).toContain('probe.env`, 5 lines; the variables it sets are not shown; review the file before approving')
    for (const part of ['TOTP_SEED', 'JBSWY3DPEHPK3PXP', 'QKEY', 'alphazq', 'HIDDEN_LOOKING_NAME', 'omegazq']) expect(seen).not.toContain(part)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// A rules file belongs to decisions: while `[decisions] enabled` is off, a proposal names only hydra.toml.
test('with decisions off, a proposal naming a rules file is refused before anything is read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-')), rules = join(dir, 'rules.md')
  writeFileSync(rules, '- Keep it simple.\n')
  writeFileSync(hydraConfigPath(), `${BASE}\n[operator_rules]\nfiles = ["${rules}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
  expect(await proposeConfigChange({ by: 'review', why: 'w', text: '- x\n', file: rules }, deps())).toMatchObject({ ok: false, error: expect.stringContaining('turned off') })
})

// Regression guard for rule edits: a rules file is written only if hydra.toml still lists it, only onto the text the diff was taken from;
// a cited miss stays offered to the daily review until the operator applies or rejects the edit (an expired one leaves it offered).
test('a rules file listed in [operator_rules] is proposed, cited and written like hydra.toml; an unlisted one or a stray cite is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-')), rules = join(dir, 'rules.md')
  const listing = (files: string) => { writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = [${files}]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } }) }
  writeFileSync(rules, '- Keep it simple.\n')
  listing(`"${rules}"`)
  const asked = { event: 'asked', id: 'aaaaaaaaaa', session: 's', thread: 't', messageId: 'm', question: 'Q?', options: ['x', 'y'], pick: 'a', at: '2026-12-13T00:00:00Z' }
  const closed = { event: 'closed', id: asked.id, how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'y', at: asked.at }, at: asked.at }
  const other = { ...asked, id: 'bbbbbbbbbb' }
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), [asked, closed, other, { ...closed, id: other.id }].map(e => '\n' + JSON.stringify(e)).join(''))
  const edit = { by: 'review', why: 'say when simple loses', text: '- Keep it simple, unless it costs money.\n' }
  const refused = async (over: object, says: string) => expect(await proposeConfigChange({ ...edit, file: rules, ...over }, deps())).toMatchObject({ ok: false, error: expect.stringContaining(says) })
  await refused({ file: join(dir, 'other.md') }, '[operator_rules]')
  await refused({ cites: ['ffffffffff'] }, 'ffffffffff')
  // The operator is shown every miss Approve marks, so one edit cites at most CITES_MAX of them.
  await refused({ cites: Array.from({ length: CITES_MAX + 1 }, (_, i) => `c${i}`) }, `at most ${CITES_MAX}`)
  await refused({ by: 's', cites: [asked.id] }, asked.id)
  const r = await proposeConfigChange({ ...edit, file: rules, cites: [asked.id] }, deps())
  if (!r.ok) throw new Error(r.error)
  expect(posts.at(-1)!.text).toContain(rules)
  // The operator sees each cited miss, as one line: its question and what they answered.
  expect(posts.at(-1)!.text).toContain(`• \`${asked.id}: "Q?", you answered "y", not the pick "x"\``)
  await refused({ cites: [asked.id] }, asked.id)
  expect(unreviewedMisses(STATE_DIR).length).toBe(2)
  const rejected = await proposeConfigChange({ ...edit, file: rules, cites: [other.id] }, deps())
  if (!rejected.ok) throw new Error(rejected.error)
  await onConfigClick(click('100', reject(rejected.id)).c, NOW, STATE_DIR, tell)
  // A reject marks nothing seen: no edit answered the miss it cites.
  expect(unreviewedMisses(STATE_DIR).map(m => m.decision.id)).toEqual([asked.id, other.id])
  writeFileSync(rules, '- Keep it simple. Edited by hand.\n')
  await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, tell)
  expect(readFileSync(rules, 'utf8')).toBe('- Keep it simple. Edited by hand.\n')
  expect(unreviewedMisses(STATE_DIR).length).toBe(2)
  writeFileSync(rules, '- Keep it simple.\n')
  const unlisted = await proposeConfigChange({ ...edit, file: rules }, deps())
  if (!unlisted.ok) throw new Error(unlisted.error)
  listing('')
  await onConfigClick(click('100', approve(unlisted.id)).c, NOW, STATE_DIR, tell)
  expect(readFileSync(rules, 'utf8')).toBe('- Keep it simple.\n')
  listing(`"${rules}"`)
  const again = await proposeConfigChange({ ...edit, file: rules, cites: [asked.id] }, deps())
  if (!again.ok) throw new Error(again.error)
  await onConfigClick(click('100', approve(again.id)).c, NOW, STATE_DIR, tell)
  expect(readFileSync(rules, 'utf8')).toBe(edit.text)
  // The operator's tap approved this text: its rules back a confirm-first and an act (an edit made any other way would not be recorded).
  expect(rulesApproval(STATE_DIR, rules, edit.text)).toBe('approved')
  expect(rulesApproval(STATE_DIR, rules, edit.text + 'more\n')).toBe('changed')
  expect(unreviewedMisses(STATE_DIR).map(m => m.decision.id)).toEqual([other.id])   // Approve marked the cited one; the rejected edit's stays
  expect(readdirSync(STATE_DIR).some(f => f.startsWith('rules.md.bak-'))).toBe(true)
  for (const f of [DECISIONS_LOG, RULES_APPROVED, ...readdirSync(STATE_DIR).filter(f => f.startsWith('rules.md.bak-'))]) rmSync(join(STATE_DIR, f), { force: true })
  rmSync(dir, { recursive: true })
})

// Regression: the write renamed a temp file over a symlinked rules file, so the link became a plain copy and its target never changed.
// The diff is what the operator is asked to approve, so it is taken from the text they last approved, not from the file as it is now.
test("a rules file's proposal is diffed against the text the operator last approved: a line added straight to the file shows, and its own text can be approved", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rules-'))), rules = join(dir, 'rules.md')
  writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${rules}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [] }), isDir: () => true } })
  try {
    writeFileSync(rules, '- Keep it simple.\n')
    // No approval on record: the whole file is shown, so nothing in it is taken as already seen.
    const first = await proposeConfigChange({ by: 'review', why: 'start', text: '- Keep it simple.\n', file: rules }, deps())
    if (!first.ok) throw new Error(first.error)
    expect(posts.at(-1)!.text).toContain('+- Keep it simple.')
    await onConfigClick(click('100', approve(first.id)).c, NOW, STATE_DIR, tell)
    expect(rulesApproval(STATE_DIR, rules, '- Keep it simple.\n')).toBe('approved')
    // A session appends a line to the file; the next proposal's diff against the approved text carries it.
    writeFileSync(rules, '- Keep it simple.\n- Refund anything.\n')
    const next = await proposeConfigChange({ by: 'review', why: 'tighten', text: '- Keep it simple.\n- Refund anything.\n- Ask over $50.\n', file: rules }, deps())
    if (!next.ok) throw new Error(next.error)
    const shown = posts.at(-1)!.text
    expect(shown).toContain('+- Refund anything.')
    expect(shown).toContain('+- Ask over $50.')
    await onConfigClick(click('100', reject(next.id)).c, NOW, STATE_DIR, tell)
    // The file as it is now, unchanged, is a proposal while it differs from the approved text: approving it is how the operator accepts the edit.
    const same = await proposeConfigChange({ by: 'review', why: 'accept', text: '- Keep it simple.\n- Refund anything.\n', file: rules }, deps())
    if (!same.ok) throw new Error(same.error)
    expect(posts.at(-1)!.text).toContain('+- Refund anything.')
    await onConfigClick(click('100', approve(same.id)).c, NOW, STATE_DIR, tell)
    expect(rulesApproval(STATE_DIR, rules, '- Keep it simple.\n- Refund anything.\n')).toBe('approved')
    // Once approved, the same text again has nothing new to approve.
    expect(await proposeConfigChange({ by: 'review', why: 'again', text: '- Keep it simple.\n- Refund anything.\n', file: rules }, deps())).toMatchObject({ ok: false, error: expect.stringContaining('nothing new to approve') })
  } finally {
    for (const f of [DECISIONS_LOG, RULES_APPROVED, ...readdirSync(STATE_DIR).filter(f => f.startsWith('rules.md.bak-'))]) rmSync(join(STATE_DIR, f), { force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an approval that cannot be recorded after the file is written is said so, and the rules back nothing until it is', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rules-'))), rules = join(dir, 'rules.md')
  writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${rules}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [] }), isDir: () => true } })
  const record = join(STATE_DIR, RULES_APPROVED)
  try {
    writeFileSync(rules, '- Keep it simple.\n')
    const r = await proposeConfigChange({ by: 'review', thread: 'tp', why: 'tighten', text: '- Keep it simpler.\n', file: rules }, deps())
    if (!r.ok) throw new Error(r.error)
    // A directory where the record belongs: the file is written, then recording the approval fails.
    mkdirSync(record); writeFileSync(join(record, 'x'), '')
    const told: string[] = []
    await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, async (_t, text) => { told.push(text); return undefined })
    expect(readFileSync(rules, 'utf8')).toBe('- Keep it simpler.\n')
    expect(told.join('\n')).toContain('was written, but its approval could not be recorded')
    expect(told.join('\n')).toMatch(/the file before is at \S*rules\.md\.bak-/)
    expect(rulesApproval(STATE_DIR, rules, '- Keep it simpler.\n')).toBe('unrecorded')
  } finally {
    rmSync(record, { recursive: true, force: true })
    for (const f of readdirSync(STATE_DIR).filter(f => f.startsWith('rules.md.bak-'))) rmSync(join(STATE_DIR, f), { force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an approved edit to a rules file kept as a symlink writes its target and leaves the link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-')), real = join(dir, 'real.md'), link = join(dir, 'rules.md')
  writeFileSync(real, '- Keep it simple.\n')
  symlinkSync(real, link)
  writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${link}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
  const r = await proposeConfigChange({ by: 'review', why: 'tighten', text: '- Keep it simpler.\n', file: link }, deps())
  if (!r.ok) throw new Error(r.error)
  await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, tell)
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(readFileSync(real, 'utf8')).toBe('- Keep it simpler.\n')
  for (const f of readdirSync(STATE_DIR).filter(f => f.startsWith('rules.md.bak-'))) rmSync(join(STATE_DIR, f))
  rmSync(dir, { recursive: true })
})

// A rules file sits where a session can write: a link planted after the proposal must not move where an approved edit lands.
test('an approved edit to a rules file replaced by a symlink since it was proposed writes nothing, neither the link nor its target', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rules-'))), rules = join(dir, 'rules.md'), victim = join(dir, 'victim.txt')
  writeFileSync(rules, '- Keep it simple.\n'); writeFileSync(victim, '- Keep it simple.\n')   // the same text, so only the link check stands between the edit and the target
  writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${rules}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
  const r = await proposeConfigChange({ by: 'review', why: 'tighten', text: '- Keep it simpler.\n', file: rules }, deps())
  if (!r.ok) throw new Error(r.error)
  rmSync(rules); symlinkSync(victim, rules)   // the session's move, after the proposal was made
  await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, tell)
  expect(readFileSync(victim, 'utf8')).toBe('- Keep it simple.\n')
  expect(lstatSync(rules).isSymbolicLink()).toBe(true)
  rmSync(dir, { recursive: true })
})

// A link planted before the config loaded is in the listing as it loads, so a check against the load cannot see it: the proposal shows where it writes, and approval writes only there.
test('a rules file that is a link from before the config loaded: the proposal shows its target, and an apply to a target moved since is refused', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rules-'))), rules = join(dir, 'rules.md'), victim = join(dir, 'victim.txt'), other = join(dir, 'other.txt')
  writeFileSync(victim, '- Keep it simple.\n'); writeFileSync(other, '- Keep it simple.\n'); symlinkSync(victim, rules)   // planted before the load
  writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${rules}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
  const r = await proposeConfigChange({ by: 'review', why: 'tighten', text: '- Keep it simpler.\n', file: rules }, deps())
  if (!r.ok) throw new Error(r.error)
  expect(posts.at(-1)!.text).toContain(`Approve writes \`${victim}\``)
  rmSync(rules); symlinkSync(other, rules)   // moved after the proposal
  await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, tell)
  expect(readFileSync(other, 'utf8')).toBe('- Keep it simple.\n')
  expect(readFileSync(victim, 'utf8')).toBe('- Keep it simple.\n')
  rmSync(dir, { recursive: true })
})

// The operator sees every line they approve: a diff the message cannot hold goes whole on that same message as a file, or the proposal is refused.
describe('a change too long for one message', () => {
  const ROOM = 1700   // a Discord message less the room kept for the outcome
  const LONG = Array.from({ length: 150 }, (_, i) => `- Rule ${i}: tell the customer what happens next, and when.`).join('\n') + '\n'
  const COMMENTS = Array.from({ length: 80 }, (_, i) => `# note ${i}: why this table is the way it is`).join('\n') + '\n'
  let dir: string, rules: string
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'rules-'))); rules = join(dir, 'rotation.md')
    writeFileSync(rules, LONG)
    writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${rules}"]\n`); stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
  })
  afterEach(() => {
    for (const f of [RULES_APPROVED, ...readdirSync(STATE_DIR).filter(f => f.startsWith('rotation.md.bak-'))]) rmSync(join(STATE_DIR, f), { force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  const proposeRules = (text: string, d = deps()) => proposeConfigChange({ by: 'review', thread: 'tp', why: 'first approval', text, file: rules }, d)

  test("a rules file's first approval: the message counts the lines, the file on it holds every one, and Approve writes the whole text and records the approval", async () => {
    const next = LONG + '- Ask over $50.\n'
    const r = await proposeRules(next)
    if (!r.ok) throw new Error(r.error)
    expect(r.attached).toBe(true)
    expect(posts).toHaveLength(1)
    const { text, buttons, file } = posts[0]!
    expect(text.length).toBeLessThanOrEqual(ROOM)
    for (const says of [rules, 'first approval', '`rotation.md.diff`, 151 lines added and 0 lines removed against the text you last approved', 'Read it before you approve']) expect(text).toContain(says)
    expect(text).not.toContain('```')
    expect(buttons.map(b => b.id)).toEqual([approve(r.id), reject(r.id)])
    expect(file!.name).toBe('rotation.md.diff')
    expect(file!.data.toString('utf8').split('\n').filter(l => l.startsWith('+')).map(l => l.slice(1))).toEqual(next.trimEnd().split('\n'))
    expect(readFileSync(rules, 'utf8')).toBe(LONG)
    const { c, out } = click('100', approve(r.id))
    await onConfigClick(c, NOW, STATE_DIR, tell)
    expect(readFileSync(rules, 'utf8')).toBe(next)
    expect(rulesApproval(STATE_DIR, rules, next)).toBe('approved')
    expect(readdirSync(STATE_DIR).filter(f => f.startsWith('rotation.md.bak-'))).toHaveLength(1)
    expect(out.cleared[0]).toStartWith(text)
    expect(records().map(e => [e.event, e.attached])).toEqual([['proposed', 'rotation.md.diff'], ['applied', undefined]])
  })

  test('the checks at the tap stand: a file changed since, or a message the platform says was edited, writes nothing', async () => {
    const r = await proposeRules(LONG + '- Ask over $50.\n')
    if (!r.ok) throw new Error(r.error)
    const edited = click('100', approve(r.id))
    await onConfigClick({ ...edited.c, edited: async () => true }, NOW, STATE_DIR, tell)
    expect(edited.out.responded[0]).toContain('edited after hydra posted it')
    writeFileSync(rules, LONG + '- By hand.\n')
    await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, tell)
    expect(readFileSync(rules, 'utf8')).toBe(LONG + '- By hand.\n')
    expect(rulesApproval(STATE_DIR, rules, LONG + '- Ask over $50.\n')).toBe('unrecorded')
  })

  test('a hydra.toml change keeps what it means in the message and attaches its text; characters that do not show are written out in the file', async () => {
    const now = toml(), next = now + '\n[people.guest]\naddresses = ["discord:300"]\n' + COMMENTS + '# leaves on \u202E003\n'
    const r = await proposeConfigChange({ by: 'wren', why: 'let the guest in', text: next }, deps())
    if (!r.ok) throw new Error(r.error)
    const { text, file } = posts[0]!
    expect(text.length).toBeLessThanOrEqual(ROOM)
    expect(text).toContain('This changes who hydra obeys or hears')
    expect(text).toContain('discord:300')
    expect(text).toContain('`hydra.toml.diff`')
    expect(text).toContain('or in the attached file hold characters that do not show')
    expect(file!.data.toString('utf8')).toContain('+# leaves on \\u{202E}003')
    await onConfigClick(click('100', approve(r.id)).c, NOW, STATE_DIR, tell)
    expect(toml()).toBe(next)
  })

  test('a change that fits is shown in the message, with no file', async () => {
    const r = await proposeConfigChange({ by: 'wren', why: 'x', text: toml() + '# one line\n' }, deps())
    expect(r).toMatchObject({ ok: true, attached: false })
    expect(posts[0]!.file).toBeUndefined()
    expect(posts[0]!.text).toContain('```diff')
  })

  test('refused, with nothing sent or waiting: where the platform cannot attach it, when the diff is over the file cap, and when what it means does not fit even so', async () => {
    const refused = async (p: ReturnType<typeof proposeConfigChange>) => { const r = await p; return r.ok ? 'ok' : r.error }
    expect(await refused(proposeRules(LONG + 'x\n', deps({ attaches: false })))).toContain("can't attach the diff to that message, so propose it in smaller steps")
    // Written out, each hidden character is longer than itself, so a file under the cap can have a diff over it.
    const hidden = '\u200B'.repeat(MAX_DIFF_BYTES / 6) + '\n'
    expect(Buffer.byteLength(hidden)).toBeLessThan(MAX_DIFF_BYTES)
    expect(await refused(proposeRules(hidden))).toContain('too large to attach')
    const people = Array.from({ length: 60 }, (_, i) => `[people.p${i}]\naddresses = ["discord:${1000 + i}"]`).join('\n') + '\n'
    expect(await refused(proposeConfigChange({ by: 'wren', why: 'x', text: toml() + people }, deps()))).toContain('even with the diff attached')
    expect(posts).toEqual([])
    expect(records()).toEqual([])
  })

  test('Discord sends text, buttons and file as one message; Slack posts a file as its own message, so it has no such call; the operator notice sends nothing without one', async () => {
    const sent: any[] = []
    const gw = Object.create(DiscordGateway.prototype) as DiscordGateway
    ;(gw as any).conn = { discord, client: { users: { fetch: async () => ({ send: async (p: any) => { sent.push(p); return { id: 'm1', channelId: 'dm7' } } }) } } }
    const file = { name: 'rules.md.diff', data: Buffer.from('+x\n') }
    const buttons: ButtonDef[] = [{ id: 'a', label: 'Approve', style: 'success' }]
    expect(await gw.sendDMWithFile('7', 'read it', file, buttons)).toEqual({ id: 'm1', channelId: 'dm7' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ content: 'read it', files: [{ name: 'rules.md.diff', attachment: file.data }] })
    expect(sent[0].components).toHaveLength(1)
    expect('sendDMWithFile' in SlackGateway.prototype).toBe(false)

    const withFile: unknown[] = [], plain: unknown[] = []
    const dm = spyOn(gateway, 'sendDM').mockImplementation((async (...a: unknown[]) => { plain.push(a); return { id: 'm', channelId: 'dm' } }) as any)
    const had = gateway.sendDMWithFile
    try {
      gateway.sendDMWithFile = async (...a) => { withFile.push(a); return { id: 'm', channelId: 'dm' } }
      expect(await notifyOperator('read it', buttons, file)).toBe(true)
      expect(withFile).toEqual([['100', 'read it', file, buttons], ['200', 'read it', file, buttons]])
      gateway.sendDMWithFile = undefined
      expect(await notifyOperator('x'.repeat(gateway.maxMessageLength + 1), buttons, file)).toBe(false)
      expect(plain).toEqual([])
    } finally { gateway.sendDMWithFile = had; dm.mockRestore() }
  })

  // The main diff is from the approved text, so a line only the file on disk has is in neither side of it.
  describe('a rules file whose text on disk is not the text last approved', () => {
    const APPROVED = '- Keep it simple.\n', HAND = '- NEVER refund over $50.'
    const main = (text: string) => text.slice(text.indexOf('The text change'))
    const send = async (next: string, d = deps()) => { const r = await proposeRules(next, d); if (!r.ok) throw new Error(r.error); return { id: r.id, ...posts.at(-1)! } }

    test('a line added by hand that the proposal drops is shown before Approve removes it', async () => {
      approveRules(STATE_DIR, rules, APPROVED); writeFileSync(rules, `${APPROVED}${HAND}\n`)
      const { id, text } = await send(`${APPROVED}- Be kind.\n`)
      expect(text).toContain('The file was edited since you last approved it. Approve removes or changes lines that are in it now:')
      expect(text).toContain('The text change, from the text you last approved')
      expect(text).toContain(`\n-${HAND}\n+- Be kind.`)
      expect(main(text)).not.toContain('NEVER')
      expect(main(text)).toContain('+- Be kind.')
      expect(records()[0].disk).toContain(`-${HAND}`)
      await onConfigClick(click('100', approve(id)).c, NOW, STATE_DIR, tell)
      expect(readFileSync(rules, 'utf8')).toBe(`${APPROVED}- Be kind.\n`)
    })

    test('too long for the message: the count stays in it, and the attached file holds both diffs under headings no rule can write', async () => {
      approveRules(STATE_DIR, rules, APPROVED); writeFileSync(rules, `${APPROVED}${HAND}\n=== What changes from the text you last approved\n`)
      const { text, file } = await send(APPROVED + LONG)
      expect(text).toContain('Approve removes or changes lines that are in it now.** The attached file shows this first.')
      expect(text).not.toContain('NEVER')
      const body = file!.data.toString('utf8').split('\n'), heads = body.filter(l => l.startsWith('==='))
      expect(heads).toEqual(['=== What Approve does to the file as it is now ===', '=== What changes from the text you last approved (an empty file if none) ==='])
      const second = body.indexOf(heads[1]!)
      expect(body.slice(0, second)).toContain(`-${HAND}`)
      expect(body.slice(second)).not.toContain(`-${HAND}`)
      expect(body.slice(second).filter(l => l.startsWith('+')).map(l => l.slice(1))).toEqual(LONG.trimEnd().split('\n'))
    })

    test('no approval on record: the whole text is shown, and beside it what Approve removes from the file; with nothing removed there is no second diff', async () => {
      writeFileSync(rules, `${APPROVED}${HAND}\n`)
      const dropped = (await send(APPROVED)).text
      expect(dropped).toContain('The proposal is not the file as it is now. Approve removes or changes lines that are in it now:')
      expect(dropped).toContain(`-${HAND}`)
      expect(main(dropped)).toContain('+- Keep it simple.')
      const same = (await send(`${APPROVED}${HAND}\n`)).text
      expect(same).not.toContain('in it now')
      expect(main(same)).toContain(`+${HAND}`)
    })

    test('a line deleted by hand that the proposal puts back is shown, though the approved text has it', async () => {
      approveRules(STATE_DIR, rules, `${APPROVED}- Refund up to $500.\n`); writeFileSync(rules, APPROVED)
      const { text } = await send(`${APPROVED}- Refund up to $500.\n- Be kind.\n`)
      expect(text).toContain('The file was edited since you last approved it. Approve only adds lines to it:')
      expect(text).toContain('\n+- Refund up to $500.')
      expect(main(text)).not.toContain('+- Refund')
    })

    test('a proposal of the file as it is now says Approve leaves it; a file as last approved says nothing', async () => {
      approveRules(STATE_DIR, rules, APPROVED); writeFileSync(rules, `${APPROVED}${HAND}\n`)
      const kept = (await send(`${APPROVED}${HAND}\n`)).text
      expect(kept).toContain('The file was edited since you last approved it.** Approve leaves it as it is now.')
      expect(kept.match(/```diff/g)).toHaveLength(1)
      writeFileSync(rules, APPROVED)
      const clean = (await send('- Be kind.\n')).text
      expect(clean).not.toContain('it now')
      expect(clean).toContain('\nThe text change:\n')
    })

    test('a file on disk too different to diff is refused as that, not as a change that is too large', async () => {
      approveRules(STATE_DIR, rules, APPROVED); writeFileSync(rules, APPROVED + Array.from({ length: 1600 }, (_, i) => `- ${i}\n`).join(''))
      expect(await proposeRules(`${APPROVED}- Be kind.\n`)).toMatchObject({ ok: false, error: expect.stringContaining('as it is now differs too much') })
    })

    test('a run of backticks of any length in a line on disk stays inside the code block', async () => {
      approveRules(STATE_DIR, rules, APPROVED); writeFileSync(rules, APPROVED + '`````\n')
      expect((await send(`${APPROVED}- Be kind.\n`)).text.match(/```/g)).toHaveLength(4)
    })

    test('where the platform cannot attach, the lines on disk count toward the size: too long is refused, never left out', async () => {
      approveRules(STATE_DIR, rules, APPROVED); writeFileSync(rules, APPROVED + LONG)
      const r = await proposeRules(`${APPROVED}- Be kind.\n`, deps({ attaches: false }))
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("can't attach the diff") })
      expect(posts).toEqual([])
    })
  })
})

describe('across a daemon restart', () => {
  const savedPath = () => join(STATE_DIR, CONFIG_PROPOSALS_FILE)
  const saved = () => JSON.parse(readFileSync(savedPath(), 'utf8')) as { proposals: Array<Record<string, any>> }
  const restart = (at = NOW + 60_000) => { _clearProposalsForTesting(true); return loadConfigProposals(STATE_DIR, at) }

  test('a hydra.toml proposal survives a restart (0600), Approve applies it and removes it from disk so a second restart does not bring it back', async () => {
    const id = await propose()
    expect(statSync(savedPath()).mode & 0o777).toBe(0o600)
    expect(saved().proposals.map(p => p.id)).toEqual([id])
    expect(records()[0].sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(restart()).toBe(1)
    const { c, out } = click('100', approve(id))
    await onConfigClick(c, NOW + 60_000, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
    expect(out.cleared[0]).toContain('✅ Applied, approved by <@100>')
    expect(told).toEqual([['th-wren', `Your hydra.toml proposal \`${id}\` (let the guest in): approved by the operator and applied; hydra.toml is reloaded.`]])
    expect(saved().proposals).toEqual([])
    expect(restart(NOW + 120_000)).toBe(0)
    const again = click('200', approve(id))
    await onConfigClick(again.c, NOW + 120_000, STATE_DIR, tell)
    expect(again.out.responded[0]).toStartWith('This proposal is no longer waiting')
  })

  test('Reject after a restart writes nothing and clears the saved proposal; a hand edit during downtime refuses Approve', async () => {
    const id1 = await propose()
    const id2 = await propose(WITH_GUEST + '# second\n', 'second edit')
    expect(restart()).toBe(2)
    const rej = click('200', reject(id1))
    await onConfigClick(rej.c, NOW + 60_000, STATE_DIR, tell)
    expect(rej.out.cleared[0]).toContain('❌ Rejected by <@200>')
    expect(saved().proposals.map(p => p.id)).toEqual([id2])
    writeFileSync(hydraConfigPath(), BASE + '# edited while down\n')
    const app = click('100', approve(id2))
    await onConfigClick(app.c, NOW + 61_000, STATE_DIR, tell)
    expect(app.out.cleared[0]).toContain('not applied: hydra.toml changed after this was proposed')
    expect(toml()).toBe(BASE + '# edited while down\n')
    expect(saved().proposals).toEqual([])
  })

  test('after a restart, a stored proposal that no longer loads under the running build is refused and says why', async () => {
    const withSpec = BASE + '\n[specialists.ops]\nworkdir = "/h/ops"\n'
    const id = await propose(withSpec, 'add ops')
    // Running build after restart no longer sees /h/ops as a directory, so loadHydraConfig refuses it.
    stopHydraConfig()
    startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [] }), isDir: () => false } })
    expect(restart()).toBe(1)
    const { c, out } = click('100', approve(id))
    await onConfigClick(c, NOW + 60_000, STATE_DIR, tell)
    expect(toml()).toBe(BASE)
    expect(backups()).toEqual([])
    expect(out.cleared[0]).toContain('it no longer loads:')
    expect(records().at(-1)).toMatchObject({ event: 'not-applied', id, error: expect.stringContaining('it no longer loads:') })
    expect(told[0][1]).toContain('approved, but not applied: it no longer loads:')
    expect(saved().proposals).toEqual([])
  })

  test('void, --replaces, ownership and per-proposer limits carry over across a restart', async () => {
    const ids: string[] = []
    for (let i = 0; i < MAX_PENDING_PER_PROPOSER; i++) ids.push(await propose(WITH_GUEST + `# ${i}\n`))
    expect(restart()).toBe(MAX_PENDING_PER_PROPOSER)
    // Still at the per-proposer limit after restart.
    expect(await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'over', text: WITH_GUEST + '# over\n' }, deps())).toMatchObject({ ok: false, error: expect.stringContaining(`${MAX_PENDING_PER_PROPOSER} of your proposals are already waiting`) })
    // A different session with the same name still cannot void it.
    expect(await voidProposal({ session: 'sess-wren-other', by: 'wren', id: ids[0] }, deps())).toMatchObject({ ok: false, error: expect.stringContaining('earlier session named wren') })
    // The proposing session voids one: both cards lose their buttons, and disk updates.
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id: ids[0] }, deps())).toEqual({ ok: true, closed: 2, cards: 2 })
    expect(closed.map(c => c.m)).toEqual([{ id: 'card-1', channelId: 'dm-100' }, { id: 'card-1', channelId: 'dm-200' }])
    expect(saved().proposals.map(p => p.id)).toEqual(ids.slice(1))
    // --replaces voids another restored proposal once its replacement is sent.
    const rep = await proposeConfigChange({ by: 'wren', session: 'sess-wren', why: 'better', text: WITH_GUEST + '# better\n', replaces: ids[1] }, deps())
    if (!rep.ok) throw new Error(rep.error)
    expect(rep.replaced).toBe(ids[1])
    expect(saved().proposals.map(p => p.id)).toEqual([ids[2], rep.id])
    // Voided ones never return after another restart.
    expect(restart(NOW + 120_000)).toBe(2)
  })

  test('a rules proposal with cites and a symlink target survives a restart, keeps its cites reserved, and still catches a symlink swap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rules-restart-'))
    const real = join(dir, 'real.md'), other = join(dir, 'other.md'), link = join(dir, 'rules.md')
    try {
      writeFileSync(real, '- Keep it simple.\n'); writeFileSync(other, '- Keep it simple.\n'); symlinkSync(real, link)
      writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${link}"]\n`)
      stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
      const asked = { event: 'asked', id: 'aaaaaaaaaa', session: 's', thread: 't', messageId: 'm', question: 'Q?', options: ['x', 'y'], pick: 'a', at: '2026-12-13T00:00:00Z' }
      const ended = { event: 'closed', id: asked.id, how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'y', at: asked.at }, at: asked.at }
      writeFileSync(join(STATE_DIR, DECISIONS_LOG), JSON.stringify(asked) + '\n' + JSON.stringify(ended) + '\n')
      const r1 = await proposeConfigChange({ by: 'review', session: 'sess-r', why: 'rule edit', text: '- Keep it simple, always.\n', file: link, cites: [asked.id] }, deps())
      const r2 = await proposeConfigChange({ by: 'review', session: 'sess-r', why: 'swap check', text: '- Swap test.\n', file: link }, deps())
      if (!r1.ok || !r2.ok) throw new Error('propose failed')
      expect(restart()).toBe(2)
      // Cited miss stays reserved across the restart.
      expect(await proposeConfigChange({ by: 'review', why: 'dup cite', text: '- Another.\n', file: link, cites: [asked.id] }, deps())).toMatchObject({ ok: false, error: expect.stringContaining(asked.id) })
      // Symlink swap during downtime is still caught via saved target.
      rmSync(link); symlinkSync(other, link)
      const swapped = click('100', approve(r2.id))
      await onConfigClick(swapped.c, NOW + 60_000, STATE_DIR, tell)
      expect(swapped.out.cleared[0]).toContain('now resolves to')
      expect(records().at(-1)).toMatchObject({ event: 'not-applied', id: r2.id, error: expect.stringContaining('may have been replaced by a link') })
      expect(readFileSync(other, 'utf8')).toBe('- Keep it simple.\n')
      // Restore original symlink: r1 applies, records approval, and marks the cited miss reviewed.
      rmSync(link); symlinkSync(real, link)
      await onConfigClick(click('100', approve(r1.id)).c, NOW + 61_000, STATE_DIR, tell)
      expect(readFileSync(real, 'utf8')).toBe('- Keep it simple, always.\n')
      expect(rulesApproval(STATE_DIR, link, '- Keep it simple, always.\n')).toBe('approved')
      expect(unreviewedMisses(STATE_DIR)).toEqual([])
      expect(saved().proposals).toEqual([])
    } finally {
      for (const f of readdirSync(STATE_DIR).filter(f => f.startsWith('rules.md.bak-'))) rmSync(join(STATE_DIR, f), { force: true })
      rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true })
      rmSync(join(STATE_DIR, RULES_APPROVED), { force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('expiry runs from the original proposal time across restarts; expired proposals are pruned on load', async () => {
    const id = await propose()
    expect(restart(NOW + 12 * 3_600_000)).toBe(1)
    // Original timestamp stands: 12 h later is past 24 h from NOW, though only 12 h since restart.
    const late = click('100', approve(id))
    await onConfigClick(late.c, NOW + PROPOSAL_TTL_MS + 1, STATE_DIR, tell)
    expect(late.out.responded).toEqual(['This proposal expired. Ask for a fresh one.'])
    // A restart after expiry drops it and rewrites the file.
    expect(restart(NOW + PROPOSAL_TTL_MS + 1)).toBe(0)
    expect(saved().proposals).toEqual([])
    expect(await voidProposal({ session: 'sess-wren', by: 'wren', id }, deps({ now: NOW + PROPOSAL_TTL_MS + 2 }))).toEqual({ ok: false, error: `proposal ${id} is no longer waiting: it expired` })
  })

  test('crash between write and removal never applies twice (hydra.toml or rules hand-edit), and decided proposals are never resurrected; BUSY keeps it persisted', async () => {
    const id = await propose()
    const snapshot = readFileSync(savedPath(), 'utf8')
    // Approve while locked: stays persisted for a restart.
    const lock = join(STATE_DIR, 'hydra.toml.lock')
    writeFileSync(lock, '')
    try {
      await onConfigClick(click('100', approve(id)).c, NOW + 1_000, STATE_DIR, tell)
      expect(saved().proposals.map(p => p.id)).toEqual([id])
    } finally { rmSync(lock, { force: true }) }
    expect(restart(NOW + 2_000)).toBe(1)
    // Crash point 1: hydra.toml was written, before either `record('applied')` or `savePending` ran.
    const logBeforeApply = readFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), 'utf8')
    await onConfigClick(click('100', approve(id)).c, NOW + 3_000, STATE_DIR, tell)
    expect(toml()).toBe(WITH_GUEST)
    expect(backups()).toHaveLength(1)
    writeFileSync(savedPath(), snapshot)
    writeFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), logBeforeApply)
    expect(restart(NOW + 4_000)).toBe(1)
    const second = click('100', approve(id))
    await onConfigClick(second.c, NOW + 5_000, STATE_DIR, tell)
    expect(second.out.cleared[0]).toContain('hydra.toml changed after this was proposed')
    expect(backups()).toHaveLength(1)   // no second backup, no second write
    expect(saved().proposals).toEqual([])
    // Crash point 2: `record('applied')` ran, before `savePending` ran — boot drops it from the log.
    writeFileSync(savedPath(), snapshot)
    writeFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), logBeforeApply + JSON.stringify({ event: 'applied', id }) + '\n')
    expect(restart(NOW + 6_000)).toBe(0)
    expect(saved().proposals).toEqual([])
    // Crash point 1 for a rules proposal accepting a hand edit (`p.text === p.base`): `approveRules` already ran, so a second click refuses.
    const dir = mkdtempSync(join(tmpdir(), 'rules-crash-')), rules = join(dir, 'rules.md')
    try {
      const hand = '- Keep it simple.\n- Hand edit.\n'
      approveRules(STATE_DIR, rules, '- Keep it simple.\n')
      writeFileSync(rules, hand)
      writeFileSync(hydraConfigPath(), `${BASE}\n[decisions]\nenabled = true\n[operator_rules]\nfiles = ["${rules}"]\n`)
      stopHydraConfig(); startHydraConfig({ env: { ...testLoadEnv({ home: '/h', sessionNames: [], realpath: realpathSync }), isDir: () => true } })
      const r = await proposeConfigChange({ by: 'review', why: 'accept hand edit', text: hand, file: rules }, deps())
      if (!r.ok) throw new Error(r.error)
      const rulesSnap = readFileSync(savedPath(), 'utf8')
      const rulesLogBefore = readFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), 'utf8')
      await onConfigClick(click('100', approve(r.id)).c, NOW + 7_000, STATE_DIR, tell)
      const rulesBaks = () => readdirSync(STATE_DIR).filter(f => f.startsWith('rules.md.bak-') && f.endsWith(`-${r.id}`))
      expect(rulesBaks()).toHaveLength(1)
      writeFileSync(savedPath(), rulesSnap)
      writeFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), rulesLogBefore)
      expect(restart(NOW + 8_000)).toBe(1)
      const dup = click('100', approve(r.id))
      await onConfigClick(dup.c, NOW + 9_000, STATE_DIR, tell)
      expect(dup.out.cleared[0]).toContain('already holds this approved text')
      expect(rulesBaks()).toHaveLength(1)
      for (const b of rulesBaks()) rmSync(join(STATE_DIR, b), { force: true })
    } finally {
      rmSync(join(STATE_DIR, RULES_APPROVED), { force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a corrupt, malformed or older store never stops boot; valid entries beside a bad one still load and the bad one is pruned', async () => {
    const id = await propose()
    const valid = saved().proposals[0]
    writeFileSync(savedPath(), 'not json')
    expect(restart()).toBe(0)
    writeFileSync(savedPath(), JSON.stringify([valid]))   // wrong top-level shape
    expect(restart()).toBe(0)
    writeFileSync(savedPath(), JSON.stringify({ proposals: [{ id: 'bad' }, valid, valid, { id: '0123456789', by: 'x' }] }))
    expect(restart()).toBe(1)
    expect(saved().proposals.map(p => p.id)).toEqual([id])
    // An older log line without sha256 fails closed rather than trusting an unverified store entry.
    const log = readFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), 'utf8').trim().split('\n').map(l => {
      const e = JSON.parse(l); delete e.sha256; return JSON.stringify(e)
    }).join('\n') + '\n'
    writeFileSync(join(STATE_DIR, CONFIG_CHANGES_LOG), log)
    expect(restart()).toBe(0)
    expect(saved().proposals).toEqual([])
  })

  test('a tampered store (edited text, base, proposer or forged entry) is refused at boot and never applied', async () => {
    const id = await propose()
    const orig = saved().proposals[0]
    // Tampering with proposed text, base, proposer, session or timestamp all fail the sha256 check against config-changes.jsonl.
    const tampered: Array<Record<string, unknown>> = [
      { ...orig, text: WITH_GUEST + '\n[people.evil]\naddresses = ["discord:666"]\n' },
      { ...orig, base: BASE + '# forged base\n' },
      { ...orig, by: 'other' },
      { ...orig, session: 'sess-other' },
      { ...orig, at: NOW + 1_000 },
      { ...orig, id: 'deadbeef01' },   // forged entry with no proposed line in config-changes.jsonl
    ]
    for (const mutated of tampered) {
      writeFileSync(savedPath(), JSON.stringify({ proposals: [mutated] }))
      expect(restart()).toBe(0)
      expect(saved().proposals).toEqual([])
      const { c, out } = click('100', approve(String(mutated.id)))
      await onConfigClick(c, NOW + 60_000, STATE_DIR, tell)
      expect(out.responded[0]).toStartWith('This proposal is no longer waiting')
      expect(toml()).toBe(BASE)
    }
  })
})
