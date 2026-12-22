// A person's reaction in a session's thread reaches that session where the place says `reactions` ([places]): once, from people heard there,
// on hydra's own message when the place says `bot-messages`. 👍/👎 on a stranger prompt and the operator's 🔪 keep their own meaning.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { setHydra } from './test-hydra.js'
import { MAX_REACTIONS_PER_10_MIN, ReactionLedger, messageFate, reactionFate, reactionText, reactionsAt, type ReactionFacts } from '../../app/reactions.js'
import { PLATFORM } from '../../infra/config.js'

const OP = '100000000000000001', FRIEND = '100000000000000002', STRANGER = '100000000000000003', BOT = '100000000000000009'
const CHAN = '300000000000000001', QUIET = '300000000000000002', THREAD = '400000000000000001', OTHER_THREAD = '400000000000000002'

describe('reactionFate', () => {
  const facts = (over: Partial<ReactionFacts<string>> = {}): ReactionFacts<string> => ({ mode: 'all', held: 'sess', heard: true, seen: false, recent: 0, ...over })
  test('a new reaction from a heard person in a held thread goes on to that session', () => expect(reactionFate(facts())).toEqual({ deliver: true, to: 'sess' }))
  test.each([
    ['the place is off', { mode: 'off' as const }],
    ['no session holds the thread', { held: undefined }],
    ['the person is not heard', { heard: false }],
    ['it was taken up before', { seen: true }],
    ['the person is at the cap', { recent: MAX_REACTIONS_PER_10_MIN }],
  ])('refuses when %s', (_why, over) => expect(reactionFate(facts(over)).deliver).toBe(false))
})

describe('messageFate', () => {
  test('all takes any message, read or not', () => {
    expect(messageFate('all', { authorId: OP, content: '' }, BOT)).toBeUndefined()
    expect(messageFate('all', { unread: 'gone' }, BOT)).toBeUndefined()
  })
  test('bot-messages takes only hydra\'s own, read', () => {
    expect(messageFate('bot-messages', { authorId: BOT, content: '' }, BOT)).toBeUndefined()
    expect(messageFate('bot-messages', { authorId: OP, content: '' }, BOT)?.deliver).toBe(false)
    expect(messageFate('bot-messages', { unread: 'HTTP 429' }, BOT)?.why).toContain('could not be read')
    expect(messageFate('bot-messages', { authorId: BOT, content: '' }, null)?.deliver).toBe(false)
  })
})

describe('reactionText', () => {
  test('quotes the first non-empty line, cut at 120', () => {
    expect(reactionText('✅', '\n  Step 2: migrate the table\nmore', 'm1')).toBe('reacted ✅ to "Step 2: migrate the table"')
    expect(reactionText('✅', 'x'.repeat(200), 'm1')).toBe(`reacted ✅ to "${'x'.repeat(119)}…"`)
  })
  test('names the message when it could not be read, and skips a Discord subtext line', () => {
    expect(reactionText('✅', null, 'm1')).toBe('reacted ✅ to message m1')
    expect(reactionText('✅', '-# from a session\nStep 3: ship', 'm1')).toBe('reacted ✅ to "Step 3: ship"')
    expect(reactionText('✅', '-# only a byline', 'm1')).toBe('reacted ✅ to message m1')
  })
})

describe('reactionsAt', () => {
  const opt = (reactions: 'off' | 'bot-messages' | 'all') => ({ files: false, messages: 'addressed' as const, reactions, linkPreviews: true })
  test('a thread takes its channel\'s word; none is off', () => {
    expect(reactionsAt({ [`${PLATFORM}:${CHAN}`]: opt('all') }, PLATFORM, [THREAD, CHAN])).toBe('all')
    expect(reactionsAt({}, PLATFORM, [THREAD, CHAN])).toBe('off')
    expect(reactionsAt({ [`${PLATFORM}:${CHAN}`]: opt('all') }, PLATFORM, [THREAD, null])).toBe('off')
  })
})

describe('ReactionLedger', () => {
  test('remembers a claimed mark and counts a person\'s window of ten minutes', () => {
    const l = new ReactionLedger(), mark = ReactionLedger.mark('m', '✅', OP)
    expect(l.seen(mark)).toBe(false)
    l.claim(mark)
    expect(l.seen(mark)).toBe(true)
    expect(l.recent(OP, 0)).toBe(0)
    l.count(OP, 0)
    expect(l.recent(OP, 60_000)).toBe(1)
    expect(l.recent(OP, 10 * 60_000 + 1)).toBe(0)
  })
})

describe('the router', () => {
  let onReaction: (e: any) => Promise<void>
  const landed: Array<{ to: string; content: string; meta: Record<string, string> }> = []
  const deleted: string[] = []
  const authors: Record<string, string> = { mine: BOT, theirs: OP }
  const spies: Array<{ mockRestore(): void }> = []
  const info = { sessionId: 'sess', tmuxName: 'cedar', threadId: THREAD, createdAt: 0 } as any

  beforeAll(async () => {
    spies.push(spyOn(gateway, 'onMessage').mockImplementation((() => {}) as any))
    spies.push(spyOn(gateway, 'onReaction').mockImplementation(((cb: any) => { onReaction = cb }) as any))
    spies.push(spyOn(gateway, 'delete').mockImplementation((async (_c: string, id: string) => { deleted.push(id) }) as any))
    // An own property shadows the class's getter for this file; deleting it on the way out restores the getter.
    Object.defineProperty(gateway, 'botId', { get: () => BOT, configurable: true })
    spies.push({ mockRestore: () => { delete (gateway as any).botId } })
    spies.push(spyOn(gateway, 'fetchMessageById').mockImplementation((async (_c: string, id: string) => authors[id]
      ? { id, authorId: authors[id], authorUsername: 'x', content: `Step for ${id}\nmore`, attachmentCount: 0, createdAt: new Date() }
      : null) as any))
    spies.push(spyOn(registry, 'getByThread').mockImplementation(((t: string) => (t === THREAD ? 'sess' : undefined)) as any))
    spies.push(spyOn(registry, 'get').mockImplementation(((id: string) => (id === 'sess' ? info : undefined)) as any))
    spies.push(spyOn(transport, 'bridgeState').mockReturnValue({ connected: true } as never))
    spies.push(spyOn(transport, 'sendOrQueue').mockImplementation(((to: string, m: any) => { landed.push({ to, content: m.content, meta: m.meta }) }) as any))
    spies.push(spyOn(threadRegistry, 'persist').mockImplementation((() => {}) as any))
    ;(await import('../../app/router.js')).bindRouter()
  })
  afterAll(() => { for (const s of spies) s.mockRestore() })
  beforeEach(() => { landed.length = 0; deleted.length = 0 })

  const use = (mode: 'off' | 'bot-messages' | 'all', allow?: string[]) => spies.push(setHydra({
    operators: [OP], people: { friend: [FRIEND] },
    channels: { [CHAN]: { requireMention: false, ...(allow && { allow }) }, [QUIET]: { requireMention: false } },
    places: { [CHAN]: { reactions: mode } },
  }))
  let n = 0
  /** A reaction in THREAD under CHAN, on a message whose id is new each time unless given. */
  const react = async (userId: string, emoji: string, messageId = 'mine', where: { channelId?: string; parentChannelId?: string | null } = {}) => {
    await onReaction({ channelId: THREAD, parentChannelId: CHAN, messageId, userId, userName: `name-${userId}`, emoji, isDM: false, ...where })
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
    return n++
  }

  test('a ✅ on hydra\'s message reaches the thread\'s session, with the step it marks, once', async () => {
    use('bot-messages')
    await react(OP, '✅')
    expect(landed).toHaveLength(1)
    expect(landed[0]!.to).toBe('sess')
    expect(landed[0]!.content).toBe('reacted ✅ to "Step for mine"')
    expect(landed[0]!.meta).toMatchObject({ chat_id: THREAD, message_id: 'mine', user: `name-${OP}`, user_id: OP, operator: 'true', reaction: '✅' })
    await react(OP, '✅')
    expect(landed).toHaveLength(1)
  })

  test('bot-messages leaves a reaction on a person\'s message out; all takes it', async () => {
    use('bot-messages')
    await react(OP, '🎉', 'theirs')
    expect(landed).toHaveLength(0)
    use('all')
    await react(OP, '🎉', 'theirs')
    expect(landed.map(l => l.content)).toEqual(['reacted 🎉 to "Step for theirs"'])
  })

  test('off, a channel with no place entry, and a thread no session holds deliver nothing', async () => {
    use('off')
    await react(OP, '👀')
    use('all')
    await react(OP, '👀', 'mine', { parentChannelId: QUIET })
    await react(OP, '👀', 'mine', { channelId: OTHER_THREAD })
    expect(landed).toHaveLength(0)
  })

  test('only people heard in the channel: the allowed, not a stranger, unless the thread admitted them', async () => {
    use('all', ['friend'])
    await react(FRIEND, '🙌')
    await react(STRANGER, '🙌')
    expect(landed.map(l => l.meta.user_id)).toEqual([FRIEND])
    expect(landed[0]!.meta.operator).toBeUndefined()
    spies.push(spyOn(threadRegistry, 'isSenderAllowed').mockImplementation(((t: string, s: string) => t === THREAD && s === STRANGER) as any))
    await react(STRANGER, '🙏')
    expect(landed.map(l => l.meta.user_id)).toEqual([FRIEND, STRANGER])
    spies.pop()!.mockRestore()
  })

  test('two of the same reaction at once are delivered once: the second is seen while the first reads its message', async () => {
    use('all')
    const ev = { channelId: THREAD, parentChannelId: CHAN, messageId: 'mine', userId: FRIEND, userName: 'f', emoji: '🔁', isDM: false }
    await Promise.all([onReaction(ev), onReaction(ev)])
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
    expect(landed).toHaveLength(1)
  })

  test('bot-messages refuses a message it could not read; all delivers it without a quote', async () => {
    use('bot-messages')
    await react(OP, '🧪', 'gone')
    expect(landed).toHaveLength(0)
    use('all')
    await react(OP, '🧫', 'gone')
    expect(landed.map(l => l.content)).toEqual(['reacted 🧫 to message gone'])
  })

  // The parent delivers no reaction at all: wherever no place turns reactions on, this build must agree, whatever the event.
  test('with reactions off everywhere, 500 generated reactions deliver nothing (as before this change)', async () => {
    use('off')
    const pick = <T,>(xs: readonly T[], i: number): T => xs[(i * 7919) % xs.length]!
    for (let i = 0; i < 500; i++) {
      await onReaction({
        channelId: pick([THREAD, OTHER_THREAD, CHAN, QUIET], i), parentChannelId: pick([CHAN, QUIET, null], i + 1), messageId: pick(['mine', 'theirs', 'gone'], i + 2),
        userId: pick([OP, FRIEND, STRANGER, BOT], i + 3), userName: 'x', emoji: pick(['✅', '👍', '👎', '🎉', 'white_check_mark'], i + 4), isDM: i % 11 === 0,
      })
    }
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
    expect(landed).toHaveLength(0)
  })

  test('a thumb that answers no stranger prompt is a reaction like any other; the operator\'s 🔪 still deletes and is not delivered', async () => {
    use('all')
    await react(OP, '👍')
    expect(landed.map(l => l.content)).toEqual(['reacted 👍 to "Step for mine"'])
    await react(OP, '🔪')
    expect(deleted).toEqual(['mine'])
    expect(landed).toHaveLength(1)
  })
})
