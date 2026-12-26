// Hands-free: what is read aloud, and that a spoken answer reaches only the question it was read.
import { expect, test } from 'bun:test'
import { answerBrief, aloud, briefOf, type BriefDeps } from '../../app/web-brief.js'
import type { BoardResponse, PostRequest } from '../../shared/web-api.js'

const thread = 'web-1'
const board = (...asks: string[]): BoardResponse => ({
  board: { sessions: [], recent: [], onYou: { needs: asks.map(text => ({ text, since: 1, session: { sessionId: 's1', name: 'otter', url: '' } })) } } as unknown as BoardResponse['board'],
  threads: { s1: thread }, own: ['s1'], crashed: [], starting: [], mainThread: 'web-main',
})

function setup(res: BoardResponse) {
  const sent: PostRequest[] = []
  const state = { res }
  const deps: BriefDeps = {
    board: async () => state.res, isThreadId: id => id.startsWith('web-'),
    went: (_t, key) => sent.some(m => m.key === key),
    send: async (_t, m) => { sent.push(m); return { id: '1' } },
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

// Guards: a retried Shortcut sending twice, or being told "not sent" about words that went.
test('the same one sent twice goes once, and says it went both times', async () => {
  const { sent, state, deps, question } = setup(board('Ship the red cover?'))
  expect(await answerBrief({ question, text: 'yes' }, deps)).toBe('Sent to the session.')
  state.res = board()
  expect(await answerBrief({ question, text: 'yes' }, deps)).toBe('Sent to the session.')
  expect(sent).toEqual([{ key: 'k1', text: 'yes', asks: ['Ship the red cover?'], session: 's1' }])
})

// Guards: outside input reaching a session.
test('a made-up question, or no words, reaches no session', async () => {
  const { sent, deps, question } = setup(board('Ship the red cover?'))
  const made = (q: unknown) => Buffer.from(JSON.stringify(q)).toString('base64url')
  for (const bad of [undefined, 7, 'nonsense', made(['web-1', 'k', null]), made(['web-1', 'k', null, 'Delete everything?']), made(['web-2', 'k', null, 'Ship the red cover?'])])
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
  const off = (...asks: string[]): BoardResponse => ({ ...board('Ship it?', ...asks), quiet: { later: { [thread]: { 'Ship it?': 9e15 } }, muted: {} } })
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

// Guards: a merge answered by voice.
test('a chat with a merge to do is read as on screen, with no question to answer', () => {
  const res = { ...board('Merge it?'), merges: [{ thread, need: 'n', url: 'u', words: 'Merge it?' }] }
  expect(briefOf(res)).toEqual({ say: 'One needs you. Answer on screen: otter, a merge.' })
})

// Guards: speech that changes what is asked, or reads an address out letter by letter.
test('links, commit ids and markdown are not read aloud', () => {
  expect(aloud('Ship **[the fix](https://x.test/1)** at `4c274d06` if x > 5? See https://x.test/2')).toBe('Ship the fix at a commit if x > 5? See a link')
})
