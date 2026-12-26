// The lines hydra posts into a web chat about a session's Slack and session traffic are still there after a reload.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { noteDeps } from '../../app/rolling-notes.js'
import { keepPosts, runPosts } from '../../app/protocol/run-posts.js'
import { withRunPosts } from '../../app/web-chat.js'
import { showLine } from '../../connectors/slack/runtime.js'
import { postedLine } from '../../connectors/slack/lines.js'
import { WebGateway } from '../../gateways/web.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'

const web = new WebGateway('/unused')
const real = { page: (gateway as { page?: unknown }).page, isThreadId: gateway.isThreadId, send: gateway.send, edit: gateway.edit, delete: gateway.delete }
/** The daemon's gateway, as the web one. */
const onWeb = () => Object.assign(gateway, { page: web.page, isThreadId: (id: string) => web.isThreadId(id), send: web.send.bind(web), edit: web.edit.bind(web), delete: web.delete.bind(web) })
afterEach(() => { Object.assign(gateway, real) })

const thread = () => `web-${crypto.randomUUID()}`
/** What a page opened now is told of the chat, with `messages` already in the logs. */
const reload = (id: string, messages: Parameters<typeof withRunPosts>[0]['messages'] = []) => withRunPosts({ messages, notices: [], activity: [] }, runPosts(id))

// Guards: a line gone after a reload, out of its place, or one that lost the link to its Slack message.
test('a line about Slack or another session is there after a reload, by its own time, with its link', async () => {
  onWeb()
  const id = thread()
  showLine(id, emoji => postedLine(emoji, 'https://x.slack.com/archives/C1/p1', 'on it'))
  await noteDeps.send(id, '📨 from 🦦 otter → done', false)
  // A notice hydra rebuilds from its own records is not kept: it would show twice.
  await web.send(id, 'handed off')
  const read = reload(id)
  expect(read.notices.map(n => n.text)).toEqual([expect.stringContaining('[thread](<https://x.slack.com/archives/C1/p1>)'), '📨 from 🦦 otter → done'])
  expect(read.notices.every(n => !Number.isNaN(Date.parse(n.at)))).toBe(true)
})

// Guards: a rolling note rewritten or moved, and the old words coming back on a reload.
test('a kept line that is edited or deleted stays so', async () => {
  onWeb()
  const id = thread()
  const line = await noteDeps.send(id, 'first', true)
  await noteDeps.edit(id, line, 'second')
  expect(reload(id).notices.map(n => n.text)).toEqual(['second'])
  await noteDeps.remove(id, line)
  expect(reload(id).notices).toEqual([])
})

// Guards: run posts written before lines were kept beside them being lost.
test('a thread\'s run posts already on disk are read', () => {
  onWeb()
  const id = thread()
  mkdirSync(join(STATE_DIR, 'web-run-posts'), { recursive: true })
  writeFileSync(join(STATE_DIR, 'web-run-posts', `${id}.json`), JSON.stringify({ posts: [{ id: '1', at: new Date().toISOString(), text: 'round 1' }], struck: [] }))
  expect(reload(id).notices.map(n => n.text)).toEqual(['round 1'])
})

// Guards: the option reaching Discord or Slack, whose own history already has the line.
test('off web the option changes nothing in what is sent', async () => {
  const send = spyOn(gateway, 'send').mockResolvedValue({ id: '1', channelId: 'c' })
  const isThread = spyOn(gateway, 'isThreadId').mockReturnValue(true)
  try {
    expect((gateway as { page?: unknown }).page).toBeUndefined()
    await safeSend('123456789012345678', 'line', { subtext: true, unfurl: false })
    await safeSend('123456789012345678', 'line', { subtext: true, unfurl: false, keep: true })
    await noteDeps.send('123456789012345678', 'note', false)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    expect(send.mock.calls[2]![2]).not.toHaveProperty('keep')
  } finally { send.mockRestore(); isThread.mockRestore() }
})

// Guards: a rolling note rewritten in place vanishing on a reload: one older than a line is kept, or posted before lines were.
test('an edited rolling note is kept though its copy aged out or never was, and its age counts from the edit', async () => {
  onWeb()
  const id = thread()
  const old = new Date(Date.now() - 31 * 86_400_000).toISOString()
  mkdirSync(join(STATE_DIR, 'web-run-posts'), { recursive: true })
  writeFileSync(join(STATE_DIR, 'web-run-posts', `${id}.json`), JSON.stringify({ posts: [{ id: '5', at: old, text: 'then', line: true }], struck: [] }))
  await noteDeps.edit(id, '5', 'now')
  expect(reload(id).notices.map(n => [n.text, n.at])).toEqual([['now', old]])
  await noteDeps.edit(id, '6', 'posted before')
  expect(reload(id).notices.map(n => n.text)).toEqual(['now', 'posted before'])
})

// Guards: an edit or a delete of a run's message changing what its run kept, which only the run changes.
test('a run\'s post is not changed by an edit or a delete', async () => {
  onWeb()
  const id = thread()
  keepPosts(id, [{ id: '7', at: new Date().toISOString(), text: 'round 1' }])
  await web.edit(id, '7', 'edited')
  await web.delete(id, '7')
  expect(reload(id).notices.map(n => n.text)).toEqual(['round 1'])
})
