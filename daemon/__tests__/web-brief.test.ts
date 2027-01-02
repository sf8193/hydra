// Hands-free: what is read aloud, and that a spoken answer reaches only the question it was read.
import { expect, test } from 'bun:test'
import { answerBrief, aloud, briefOf, replyBrief, tellBrief, type BriefDeps } from '../../app/web-brief.js'
import { isTypedCommand } from '../../app/typed-commands.js'
import type { ChatMessage } from '../../shared/chat-entry.js'
import { saidAskId } from '../../shared/home-board.js'
import type { BoardResponse, PostRequest } from '../../shared/web-api.js'

const thread = 'web-1', id = (text: string) => saidAskId('s1', text)
const board = (...asks: string[]): BoardResponse => ({
  board: { sessions: [], recent: [], onYou: { needs: asks.map(text => ({ text, since: 1, session: { sessionId: 's1', name: 'otter', url: '' } })) } } as unknown as BoardResponse['board'],
  threads: { s1: thread }, own: ['s1'], crashed: [], starting: [], mainThread: 'web-main',
})

function setup(res: BoardResponse) {
  const sent: PostRequest[] = []
  const state = { res, chat: [] as ChatMessage[], working: undefined as string | undefined }
  const deps: BriefDeps = {
    board: async () => state.res, isThreadId: id => id.startsWith('web-'),
    went: (_t, key) => sent.some(m => m.key === key),
    send: async (_t, m) => { sent.push(m); return { id: '1' } },
    running: () => [{ name: 'main', thread: 'web-main' }, { name: 'otter', thread }],
    chat: () => state.chat, working: async () => state.working,
  }
  return { sent, state, deps, question: briefOf(res, 'k1').question! }
}

// Guards: an answer meant for one question landing on the next one.
test('an answer to a question that changed or was answered is refused', async () => {
  for (const after of [board('Ship the green cover?'), board()]) {
    const { sent, state, deps, question } = setup(board('Ship the red cover?'))
    state.res = after
    expect(await answerBrief({ question, text: 'yes' }, deps)).toBe('Not sent: that question is no longer open.')
    expect(sent).toHaveLength(0)
  }
})

// Guards: a spoken answer refused because the session said its question in other words meanwhile.
test('an answer still reaches a question its session reworded', async () => {
  const asked = (text: string) => { const res = board(text); res.board.onYou!.needs[0]!.askId = 'a-1'; return res }
  const { sent, state, deps, question } = setup(asked('Ship it?'))
  state.res = asked('Ship it today?')
  expect(await answerBrief({ question, text: 'yes' }, deps)).toBe('Sent to otter.')
  expect(sent[0]!.asks).toEqual(['a-1'])
})

// Guards: a retried Shortcut sending twice, or being told "not sent" about words that went.
test('the same one sent twice goes once, and says it went both times', async () => {
  const { sent, state, deps, question } = setup(board('Ship the red cover?'))
  expect(await answerBrief({ question, text: 'yes' }, deps)).toBe('Sent to otter.')
  state.res = board()
  expect(await answerBrief({ question, text: 'yes' }, deps)).toBe('Sent to otter.')
  expect(sent).toEqual([{ key: 'k1', text: 'yes', asks: [id('Ship the red cover?')], session: 's1' }])
})

// Guards: outside input reaching a session.
test('a made-up question, or no words, reaches no session', async () => {
  const { sent, deps, question } = setup(board('Ship the red cover?'))
  const made = (q: unknown) => Buffer.from(JSON.stringify(q)).toString('base64url')
  for (const bad of [undefined, 7, 'nonsense', made(['web-1', 'k', null]), made(['web-1', 'k', null, 'Delete everything?']), made(['web-2', 'k', null, id('Ship the red cover?')])])
    expect(await answerBrief({ question: bad, text: 'yes' }, deps)).toBe('Not sent: that question is no longer open.')
  expect(await answerBrief({ question, text: '  ' }, deps)).toBe('Not sent: I heard no words.')
  expect(sent).toHaveLength(0)
})

// Guards: a "yes" to a guest going to its host, and dictated words run as a command.
test('a guest is answered on screen, and a command word arrives behind the question', async () => {
  const guest = { ...board('Ship it?'), own: [] }
  expect(briefOf(guest)).toEqual({ say: 'One needs you. Answer on screen: otter, on screen only.' })
  const { sent, state, deps, question } = setup(board('Ship it?'))
  await answerBrief({ question, text: 'restart' }, deps)
  await answerBrief({ question: briefOf(board('Ship it?'), 'k3').question, text: 'kill' }, deps)
  expect(sent.map(m => m.text)).toEqual(['You asked "Ship it?" I say: restart', 'You asked "Ship it?" I say: kill'])
  state.res = guest
  expect(await answerBrief({ question: briefOf(board('Ship it?'), 'k2').question, text: 'yes' }, deps)).toBe('Not sent: answer that one on screen.')
})

// Guards: a bare "yes" clearing a question that was never read.
test('with a second question waiting, the answer names the one read', async () => {
  const { sent, deps, question } = setup(board('Ship it?', 'Delete the table?'))
  await answerBrief({ question, text: 'yes' }, deps)
  expect(sent.map(m => m.text)).toEqual(['You asked "Ship it?" I say: yes'])
})

// Guards: the same, where the second question is listed under a parent's item.
test('a question a parent lists for the session counts as a second one', async () => {
  const res = board('Ship it?')
  res.board.onYou!.needs.push({ text: 'Delete the table?', since: 2, session: { sessionId: 'p1', name: 'wolf', url: '' }, chip: { name: 'otter' } })
  const { sent, deps, question } = setup(res)
  await answerBrief({ question, text: 'yes' }, deps)
  expect(sent.map(m => m.text)).toEqual(['You asked "Ship it?" I say: yes'])
})

// Guards: a question put off with Later read aloud all the same, or ended unnamed by the answer to another.
test('a question put off is not read, and the one read is named', async () => {
  const off = (...asks: string[]): BoardResponse => ({ ...board('Ship it?', ...asks), quiet: { snoozedUntil: { [id('Ship it?')]: 9e15 }, mutedThreads: {} } })
  expect(briefOf(off())).toEqual({ say: 'Nothing needs you.' })
  const { sent, deps, question } = setup(off('Delete the table?'))
  expect(briefOf(off('Delete the table?')).say).toBe('One needs you. otter asks: Delete the table?')
  await answerBrief({ question, text: 'no' }, deps)
  expect(sent.map(m => m.text)).toEqual(['You asked "Delete the table?" I say: no'])
})

// Guards: a yes to a question only half heard.
test('a question too long to read in full is not answered by voice', () => {
  expect(briefOf(board(`Ship it, ${'and '.repeat(120)}not keep it?`))).toEqual({ say: 'One needs you. Answer on screen: otter, too long to read.' })
})

// Guards: a card read without its choices, or with another card's that asks in the same words.
test('a card is read with its own choices', () => {
  const res = board('Ship it?'), option = (label: string) => [{ choice: 'a', label }]
  res.board.onYou!.needs[0]!.askId = 'd2'
  res.cards = { [thread]: [{ id: 'd1', question: 'Ship it?', options: option('Never') }, { id: 'd2', question: 'Ship it?', options: option('Today') }] }
  expect(briefOf(res).say).toContain('Choices: a, Today.')
})

// Guards: a merge answered by voice.
test('a chat with a merge to do is read as on screen, with no question to answer', () => {
  const res = { ...board('Merge it?'), asks: [{ threadId: thread, prUrl: 'u' }] } as unknown as BoardResponse
  expect(briefOf(res)).toEqual({ say: 'One needs you. Answer on screen: otter, a merge.' })
})

// Guards: speech that changes what is asked, or reads an address out letter by letter.
test('links, commit ids and markdown are not read aloud', () => {
  expect(aloud('Ship **[the fix](https://x.test/1)** at `4c274d06` if x > 5? See https://x.test/2')).toBe('Ship the fix at a commit if x > 5? See a link')
})

// Guards: words reaching a session nobody named, or run as a hydra command, or sent twice by a repeat.
test('told by name, once, behind the voice note, never as a command', async () => {
  const { sent, deps } = setup(board())
  for (const name of ['otte', '', undefined]) expect((await tellBrief({ name, text: 'hi', key: 'a' }, deps)).say).toStartWith('Not sent.')
  expect(sent).toHaveLength(0)
  const first = await tellBrief({ name: ' Otter. ', text: 'restart', key: 'a' }, deps)
  expect(first.say).toBe('Sent to otter.')
  expect(await tellBrief({ name: 'otter', text: 'restart', key: 'a' }, deps)).toEqual(first)
  expect(sent).toHaveLength(1)
  expect(sent[0]!.session).toBe('s1')
  expect(sent[0]!.text).toContain('ask before you merge')
  expect(isTypedCommand(sent[0]!.text, { liveThread: false })).toBe(false)
})

// Guards: a message wiping a question, or standing in for a tap on a merge.
test('nothing is told over an open question, a put off one, or a merge', async () => {
  const off: BoardResponse = { ...board('Ship it?'), quiet: { snoozedUntil: { [id('Ship it?')]: 9e15 }, mutedThreads: {} } }
  const followed = board()
  followed.board.onYou!.needs.push({ text: 'Ship it?', since: 1, session: { sessionId: 'p1', name: 'wolf', url: '' }, chip: { name: 'otter' } })
  const deep = board()
  deep.board.onYou!.needs.push({ text: 'Mine', since: 1, session: { sessionId: 'p1', name: 'wolf', url: '' }, chip: { name: 'sage' }, folded: [{ text: 'Ship it?', since: 1, session: { sessionId: 's1', name: 'otter', url: '' } }] })
  const card = { ...board(), cards: { [thread]: [{ id: 'c', question: 'Ship it?', options: [] }] } }
  const merge = { ...board(), asks: [{ threadId: thread, prUrl: 'u' }] } as unknown as BoardResponse
  for (const [res, why] of [[board('Ship it?'), 'What needs me'], [off, 'What needs me'], [followed, 'What needs me'], [deep, 'What needs me'], [card, 'What needs me'], [merge, 'on screen']] as const) {
    const { sent, deps } = setup(res)
    expect((await tellBrief({ name: 'otter', text: 'yes', key: 'a' }, deps)).say).toContain(why)
    expect(sent).toHaveLength(0)
  }
})

// Guards: an old reply, or older work's, heard as the answer to what was just asked.
test('the reply read is the newest finished one, and says when the session is still working', async () => {
  const { state, deps } = setup(board())
  const said = (at: string, text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ id: at, at, text, from: { who: 'session' }, files: [], ...more })
  const after = '2026-01-01T00:00:02.000Z'
  state.chat = [said('2026-01-01T00:00:01.000Z', 'Old news.'), said('2026-01-01T00:00:03.000Z', 'idle', { latest: true })]
  expect(await replyBrief('otter', null, deps)).toBe('otter said: Old news.')
  expect(await replyBrief('otter', after, deps)).toBe('No reply yet.')
  state.working = 's1'
  state.chat.push(said('2026-01-01T00:00:04.000Z', `Done. ${'More words here. '.repeat(60)}`))
  const read = await replyBrief('otter', after, deps)
  expect(read).toStartWith('otter is still working. Its last message: Done.')
  expect(read).toEndWith("here. There's more on screen.")
  expect(read.length).toBeLessThanOrEqual(600)
})

// Guards: the loop reading one question twice, or saying nothing waits when something does.
test('the next read skips what was heard, and says what is left', () => {
  const res = board('Ship it?')
  res.board.onYou!.needs.push({ text: 'Tea?', since: 2, session: { sessionId: 's2', name: 'wolf', url: '' } })
  res.threads.s2 = 'web-2'
  res.own.push('s2')
  const one = briefOf(res, 'k'), two = briefOf(res, 'k', one.heard)
  expect(two.say).toBe('Next. wolf asks: Tea?')
  expect(briefOf(res, 'k', two.heard)).toEqual({ say: 'That was the last one. 2 still wait on screen.' })
  expect(briefOf(board(), 'k', two.heard)).toEqual({ say: 'That was the last one.' })
})
