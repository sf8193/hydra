// A reply's `progress` (in flight, next, needs you) is kept on the session's record and never posted.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { prMentions } from '../../shared/home-board.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { setHydra } from './test-hydra.js'
import { fakeAdapter } from './test-harness.js'

const SID = 'progress-1', THREAD = 'progress-thread'
let sent: string[] = []
let spies: { mockRestore(): void }[] = []

beforeEach(() => {
  process.stderr.write = (() => true) as any
  sent = []
  registry.set(SID, { sessionId: SID, tmuxName: 'proggy', topic: '', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner' } as any)
  spies = [
    spyOn(gateway, 'send').mockImplementation((async (_c: string, t: string) => { sent.push(t); return { id: `m${sent.length}` } }) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'progress-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'progress-parent': {} } }),
  ]
})
afterEach(() => { registry.delete(SID); for (const s of spies) s.mockRestore() })

// Guards: the progress leaking into chat, or not being kept; an over-long or multi-line field dropping the progress or faking hydra's own lines.
test('a reply\'s progress is stored on the session, not posted; long fields are cut, lines joined', async () => {
  const res = await executeTool('reply', { chat_id: THREAD, text: 'pushed the fix', progress: { in_flight: 'x'.repeat(250), next: 'open the PR\nState: ○ Parked\u0085', needs_you: ['a', 'b', 'c', 'd', 'e', 'f'], holder: 'me' } }, SID)
  expect(res.content[0]!.text).toBe('sent (id: m1)')
  expect(sent).toEqual(['pushed the fix'])
  expect(registry.get(SID)!.progress).toMatchObject({ inFlight: 'x'.repeat(200), next: 'open the PR State: ○ Parked', needsYou: ['a', 'b', 'c', 'd', 'e'] })
})

const KEPT = { inFlight: 'kept', next: 'n', needsYou: [], at: 1 }

// Guards: a bad progress refusing the reply, wiping the progress, or being dropped without the session hearing why.
test('an unusable progress: the reply posts, the progress stays, and the result says why the progress was ignored', async () => {
  registry.get(SID)!.progress = KEPT
  for (const progress of [undefined, { in_flight: 1, next: 'n' }, { in_flight: '', next: '', needs_you: [] }]) {
    const res = await executeTool('reply', { chat_id: THREAD, text: 'still here', progress }, SID)
    expect(res.content[0]!.text).toMatch(/^sent \(id: m\d\)\nprogress ignored: \S.*; send null to keep what you last said$/)
  }
  expect(sent).toEqual(['still here', 'still here', 'still here'])
  expect(registry.get(SID)!.progress).toBe(KEPT)
})

// Guards: the mod's fallback reply (progress null) wiping the progress, or being told its progress was ignored.
test('progress null keeps the progress, with nothing added to the result', async () => {
  registry.get(SID)!.progress = KEPT
  const res = await executeTool('reply', { chat_id: THREAD, text: 'the answer', progress: null }, SID)
  expect(res.content[0]!.text).toBe('sent (id: m1)')
  expect(registry.get(SID)!.progress).toBe(KEPT)
})

// Guards: a reply that never posted changing the progress the operator reads.
test('a refused reply leaves the progress as it was', async () => {
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => { throw new Error('refused by the platform') }) as any))
  const progress = { in_flight: 'new', next: 'n', needs_you: [] }
  for (const chat_id of [THREAD, 'slack:C0NOPE']) expect((await executeTool('reply', { chat_id, text: 'hi', progress }, SID)).isError).toBe(true)
  expect(registry.get(SID)!.progress).toBeUndefined()
})

// The runs as Slack links, to read them in one string.
const linkPrs = (text: string, known: string[]) => prMentions(text, known).map(r => r.url ? `<${r.url}|${r.text}>` : r.text).join('')

// Guards: a PR named in progress linking to the wrong PR, or to a guessed repo.
test('prMentions links only PRs the session owns, in every way progress names them', () => {
  const known = ['https://github.com/angellist/treasury/pull/10064', 'https://github.com/angellist/venture/pull/41095']
  expect(linkPrs('PR #10064 is open; venture#41095 green; angellist/treasury#10064 too', known)).toBe(
    'PR <https://github.com/angellist/treasury/pull/10064|#10064> is open; <https://github.com/angellist/venture/pull/41095|venture#41095> green; <https://github.com/angellist/treasury/pull/10064|angellist/treasury#10064> too')
  expect(linkPrs('fibs#43 and #7 and treasury#41095', known)).toBe('fibs#43 and #7 and treasury#41095')
})

// Guards: a PR that is both watched and a deliverable read as two candidates, so it never links.
test('prMentions: a PR known twice (watched and a deliverable) still links', () => {
  const url = 'https://github.com/o/r/pull/12'
  expect(linkPrs('#12', [url, `${url}/files`])).toBe(`<${url}|#12>`)
  // A watch a merge ask made has the address in lower case, the deliverable as it was written.
  const cased = 'https://github.com/Org/MyRepo/pull/12'
  for (const text of ['MyRepo#12', 'myrepo#12']) expect(linkPrs(text, [cased.toLowerCase(), cased])).toBe(`<${cased}|${text}>`)
})

// set_progress: the same progress as a reply's, for a quiet stretch, with nothing posted.

// Guards: set_progress posting a message, or not reaching the record the Home board draws.
test('set_progress stores the progress and posts nothing', async () => {
  const res = await executeTool('set_progress', { progress: { in_flight: 'porting the parser', next: 'tests', needs_you: ['pick the split'], holder: 'me' } }, SID)
  expect(res.isError).toBeFalsy()
  expect(res.content[0]!.text).toBe('progress set, nothing posted')
  expect(sent).toEqual([])
  expect(registry.get(SID)!.progress).toMatchObject({ inFlight: 'porting the parser', next: 'tests', needsYou: ['pick the split'] })
  expect(registry.get(SID)!.lastReplyId).toBeUndefined()
})

// Guards: an overview cut or dropped on this path without the session hearing it (the result carries parseProgress's note).
test('set_progress keeps an overview and says what of it was cut', async () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ key: `T-${i}`, move: 'm', holder: 'me' }))
  const res = await executeTool('set_progress', { progress: { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', overview: { items } } }, SID)
  expect(res.content[0]!.text).toBe('progress set, nothing posted\noverview cut: 25 items, kept 24')
  expect(registry.get(SID)!.progress!.overview!.items).toHaveLength(24)
})

// Guards: a bad or null progress silently passing as an update, or wiping what the operator reads.
test('set_progress refuses a missing, bad or null progress and keeps the last one', async () => {
  registry.get(SID)!.progress = KEPT
  for (const progress of [undefined, { in_flight: 1, next: 'n' }, null]) {
    const res = await executeTool('set_progress', { progress }, SID)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toMatch(/progress not changed: \S/)
    expect(res.content[0]!.text).not.toContain('send null')   // reply's hint; here null is refused
  }
  expect(sent).toEqual([])
  expect(registry.get(SID)!.progress).toBe(KEPT)
})

// Guards: move_url dropped silently, or kept when it is not a short http(s) URL; the item must survive either way, its move drawn plain.
test('an item\'s move_url is kept as moveUrl; a bad or long one is dropped with the reason and the item stays', async () => {
  const items = [
    { key: 'A', move: 'm', holder: 'you', move_url: 'https://admin.example.com/tasks/9' },
    { key: 'B', move: 'm', holder: 'you', move_url: 'javascript:alert(1)' },
    { key: 'C', move: 'm', holder: 'you', move_url: `https://admin.example.com/${'x'.repeat(500)}` },
    { key: 'D', move: 'm', holder: 'you', move_url: 42 },
    { key: 'E', move: 'm', holder: 'you' },
  ]
  const res = await executeTool('set_progress', { progress: { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', overview: { items } } }, SID)
  expect(res.content[0]!.text).toContain('overview dropped 3 move_urls that are not http(s) URLs of at most 500 characters once encoded')
  const stored = registry.get(SID)!.progress!.overview!.items
  expect(stored.map(i => i.moveUrl)).toEqual(['https://admin.example.com/tasks/9', undefined, undefined, undefined, undefined])
  expect(stored.map(i => i.key)).toEqual(['A', 'B', 'C', 'D', 'E'])
})

// Guards: a stale move_url surviving when the session sends the item again without one (the item is replaced, not merged).
test('an item sent again without move_url has none', async () => {
  const send = (extra: object) => executeTool('set_progress', { progress: { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', overview: { items: [{ key: 'A', move: 'm', holder: 'you', ...extra }] } } }, SID)
  await send({ move_url: 'https://admin.example.com/tasks/9' })
  expect(registry.get(SID)!.progress!.overview!.items[0]!.moveUrl).toBe('https://admin.example.com/tasks/9')
  await send({})
  expect(registry.get(SID)!.progress!.overview!.items[0]!.moveUrl).toBeUndefined()
})

// Guards: whose turn it is being lost on the way to the record, or missing holder slipping past the contract.
test('holder and next_url are stored; omitting next_url clears it', async () => {
  await executeTool('reply', { chat_id: THREAD, text: 'a', progress: { in_flight: 'f', next: 'n', needs_you: [], holder: { external: 'legal' }, next_url: 'https://github.com/o/r/pull/3', meanwhile: 'idle' } }, SID)
  expect(registry.get(SID)!.progress).toMatchObject({ holder: { external: 'legal' }, nextUrl: 'https://github.com/o/r/pull/3' })
  const res = await executeTool('reply', { chat_id: THREAD, text: 'b', progress: { in_flight: 'f2', next: 'n2', needs_you: [], holder: 'me' } }, SID)
  expect(res.content[0]!.text).toBe('sent (id: m2)')
  const p = registry.get(SID)!.progress!
  expect(p.next).toBe('n2')
  expect(p.holder).toBe('me')
  expect(p).not.toHaveProperty('nextUrl')
})

// Guards: an unreadable holder passing as a turn, or a bad next_url refusing the progress; each must say why.
test('an unreadable holder is refused with the reason and the last progress stays; a bad next_url is dropped and said', async () => {
  registry.get(SID)!.progress = KEPT
  for (const holder of ['legal', { external: '' }, 3, {}]) {
    const res = await executeTool('reply', { chat_id: THREAD, text: 'x', progress: { in_flight: 'f', next: 'n', needs_you: [], holder } }, SID)
    expect(res.content[0]!.text).toMatch(/progress ignored: holder must be "you", "me" or \{ external: name \}/)
  }
  expect(registry.get(SID)!.progress).toBe(KEPT)
  const res = await executeTool('reply', { chat_id: THREAD, text: 'y', progress: { in_flight: 'f', next: 'n', needs_you: [], holder: 'you', act: { verb: 'check', via: 'page' }, next_url: 'javascript:alert(1)' } }, SID)
  expect(res.content[0]!.text).toMatch(/\nnext_url dropped: only http\(s\) URLs of at most 500 characters once encoded are kept$/)
  expect(registry.get(SID)!.progress).toMatchObject({ holder: 'you', next: 'n' })
  expect(registry.get(SID)!.progress).not.toHaveProperty('nextUrl')
})

test('progress null keeps the holder with the rest', async () => {
  registry.get(SID)!.progress = { ...KEPT, holder: 'you', phase: ['fixing'] }
  await executeTool('reply', { chat_id: THREAD, text: 'z', progress: null }, SID)
  expect(registry.get(SID)!.progress!.holder).toBe('you')
  expect(registry.get(SID)!.progress!.phase).toEqual(['fixing'])
})

// Guards: a parent's script having to parse a child's text for whose turn it is: the tool row and `hydra list --json` carry it.
test('list_sessions and the CLI list give each session\'s holder, next and next_url; one with no holder omits it', async () => {
  registry.get(SID)!.adapter = fakeAdapter({ usage: () => undefined })
  spies.push(spyOn(transport, 'bridgeState').mockReturnValue({ connected: true } as never))
  registry.get(SID)!.progress = { ...KEPT, next: 'open the PR', holder: { external: 'legal' }, nextUrl: 'https://github.com/o/r/pull/3' }
  const tool = JSON.parse((await executeTool('list_sessions', {}, 'main')).content[0]!.text).find((s: { name: string }) => s.name === 'proggy')
  expect(tool).toMatchObject({ holder: { external: 'legal' }, next: 'open the PR', next_url: 'https://github.com/o/r/pull/3' })
  const cli = await handleCLIRequest({ type: 'cli', command: 'list', id: 'l1', params: {} })
  expect((cli.data as { name: string }[]).find(s => s.name === 'proggy')).toMatchObject({ holder: { external: 'legal' }, next: 'open the PR', next_url: 'https://github.com/o/r/pull/3' })

  registry.get(SID)!.progress = KEPT
  const old = JSON.parse((await executeTool('list_sessions', {}, 'main')).content[0]!.text).find((s: { name: string }) => s.name === 'proggy')
  expect(old.next).toBe('n')
  expect(old).not.toHaveProperty('holder')
  expect(old).not.toHaveProperty('next_url')
  registry.get(SID)!.progress = undefined
  expect(JSON.parse((await executeTool('list_sessions', {}, 'main')).content[0]!.text).find((s: { name: string }) => s.name === 'proggy')).not.toHaveProperty('next')
})

// Guards: the age of a declared "you" restarting at every resend, and a script reading a turn the operator already answered.
test('the next of a declared "you" keeps its age while it is sent again; a read of the turn ends with the operator\'s answer', async () => {
  const send = (next: string) => executeTool('reply', { chat_id: THREAD, text: 't', progress: { in_flight: 'f', next, needs_you: [], holder: 'you' } }, SID)
  await send('sign the form')
  const first = registry.get(SID)!.progress!
  await new Promise(r => setTimeout(r, 5))
  await send('sign the form')
  expect(registry.get(SID)!.progress!.at).toBeGreaterThan(first.at)
  expect(registry.get(SID)!.progress!.needsSeen).toEqual({ 'sign the form': first.at })
  await send('another form')
  expect(registry.get(SID)!.progress!.needsSeen!['another form']).toBe(registry.get(SID)!.progress!.at)

  registry.get(SID)!.adapter = fakeAdapter({ usage: () => undefined })
  spies.push(spyOn(transport, 'bridgeState').mockReturnValue({ connected: true } as never))
  const read = async () => JSON.parse((await executeTool('list_sessions', {}, 'main')).content[0]!.text).find((x: { name: string }) => x.name === 'proggy')
  expect((await read()).holder).toBe('you')
  registry.get(SID)!.lastOperatorMessageAt = Date.now() + 1000
  const after = await read()
  expect(after).not.toHaveProperty('holder')
  expect(after.next).toBe('another form')
})

// Guards: a refused overview reading as a success (the call "set" and the model moves on, the board keeps the old overview).
test('set_progress with an overview it refuses is an error that leads with the refusal, and the rest is stored', async () => {
  registry.get(SID)!.progress = undefined
  const res = await executeTool('set_progress', { progress: { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', overview: { items: [{ key: 'T-1', move: 'm' }] } } }, SID)
  expect(res.isError).toBe(true)
  expect(res.content[0]!.text).toMatch(/^.*overview refused, none is set: each overview item needs .*\nstored anyway: in_flight, next, needs_you, holder$/s)
  expect(registry.get(SID)!.progress).toMatchObject({ inFlight: 'i', next: 'n' })
})

// Guards: the reply's refused overview trailing the "sent" line, where a model skims past it.
test('a reply whose overview is refused posts, and its result leads with the refusal', async () => {
  const res = await executeTool('reply', { chat_id: THREAD, text: 'pushed', progress: { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', overview: 'x' } }, SID)
  expect(sent).toEqual(['pushed'])
  expect(res.isError).toBeFalsy()   // the reply did post
  expect(res.content[0]!.text).toMatch(/^overview refused, none is set: .*\nstored anyway: in_flight, next, needs_you, holder\nsent \(id: m1\)$/s)
})

// Guards: missing holder silently tolerated forever; @me links stored raw instead of rewritten or dropped.
test('missing holder is refused with a clear reason and keeps the last progress', async () => {
  registry.get(SID)!.progress = KEPT
  const rReply = await executeTool('reply', { chat_id: THREAD, text: 'hi', progress: { in_flight: 'f', next: 'n', needs_you: [] } }, SID)
  expect(rReply.content[0]!.text).toMatch(/progress ignored: holder is required/)
  expect(registry.get(SID)!.progress).toBe(KEPT)
  const rSet = await executeTool('set_progress', { progress: { in_flight: 'f', next: 'n', needs_you: [] } }, SID)
  expect(rSet.isError).toBe(true)
  expect(rSet.content[0]!.text).toMatch(/progress not changed: holder is required/)
  expect(registry.get(SID)!.progress).toBe(KEPT)
})

test('platform @me links for known threads are rewritten to server links across next_url, move_url, url, and links; unplaced ones drop with a note; real DM links stay', async () => {
  const SERVER = '1350000000000000000'
  const KNOWN_THREAD = '1582166272206970952'
  const KNOWN_MSG = '1582166310195036234'
  const DM_CH = '1582166272206970999'
  const UNKNOWN = '1582166272206970111'
  registry.get(SID)!.threadId = KNOWN_THREAD
  registry.get(SID)!.threadUrl = `https://discord.com/channels/${SERVER}/${KNOWN_THREAD}`
  spies.push(spyOn(gateway, 'resolveLink' as any).mockImplementation(((url: string, known?: (id: string) => string | undefined) => {
    const m = /^https:\/\/discord\.com\/channels\/@me\/(\d+)(?:\/(\d+))?$/.exec(url)
    if (!m) return { url }
    if (m[1] === DM_CH) return { url }
    const k = known?.(m[1]!)
    const g = k ? /\/channels\/(\d+)\//.exec(k)?.[1] : undefined
    return g ? { url: `https://discord.com/channels/${g}/${m[1]}${m[2] ? `/${m[2]}` : ''}` } : { why: 'Discord @me link could not be placed to a known thread or DM; use the full server link' }
  }) as any))

  const res = await executeTool('set_progress', {
    progress: {
      in_flight: 'working', next: 'check thread', needs_you: [], holder: 'me',
      next_url: `https://discord.com/channels/@me/${KNOWN_THREAD}/${KNOWN_MSG}`,
      overview: {
        items: [
          {
            key: 'K-1', move: 'check it', holder: 'me',
            url: `https://discord.com/channels/@me/${KNOWN_THREAD}`,
            move_url: `https://discord.com/channels/@me/${KNOWN_THREAD}/${KNOWN_MSG}`,
            links: [`https://discord.com/channels/@me/${DM_CH}/${KNOWN_MSG}`, `https://discord.com/channels/@me/${UNKNOWN}`],
          },
        ],
      },
    },
  }, SID)
  expect(res.isError).toBeFalsy()
  expect(res.content[0]!.text).toContain('Discord @me link could not be placed')
  const p = registry.get(SID)!.progress!
  expect(p.nextUrl).toBe(`https://discord.com/channels/${SERVER}/${KNOWN_THREAD}/${KNOWN_MSG}`)
  expect(p.overview!.items[0]).toMatchObject({
    url: `https://discord.com/channels/${SERVER}/${KNOWN_THREAD}`,
    moveUrl: `https://discord.com/channels/${SERVER}/${KNOWN_THREAD}/${KNOWN_MSG}`,
    links: [`https://discord.com/channels/@me/${DM_CH}/${KNOWN_MSG}`],
  })

  // Unplaced @me next_url is dropped with a note.
  const badNext = await executeTool('set_progress', {
    progress: {
      in_flight: 'working', next: 'check', needs_you: [], holder: 'me',
      next_url: `https://discord.com/channels/@me/${UNKNOWN}`,
      overview: { items: [{ key: 'K-2', move: 'check', holder: 'me', url: `https://discord.com/channels/@me/${UNKNOWN}`, move_url: `https://discord.com/channels/@me/${UNKNOWN}/${KNOWN_MSG}` }] },
    },
  }, SID)
  expect(badNext.content[0]!.text).toContain('next_url dropped: Discord @me link could not be placed')
  expect(badNext.content[0]!.text).toContain('overview dropped 1 link: Discord @me link could not be placed')
  expect(badNext.content[0]!.text).toContain('overview dropped 1 move_url: Discord @me link could not be placed')
  expect(registry.get(SID)!.progress!.nextUrl).toBeUndefined()
  expect(registry.get(SID)!.progress!.overview!.items[0]!.url).toBeUndefined()
  expect(registry.get(SID)!.progress!.overview!.items[0]!.moveUrl).toBeUndefined()
})
