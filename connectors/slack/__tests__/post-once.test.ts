import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PICTURE_WAITS_MS } from '../../../shared/constants.js'
import { postOnce, onceSlack, textBlocks, fallbackText, checkKey, idemMetadata, NotConfirmed, NOT_CONFIRMED_HOLD_MS, READ_PAGES, READ_PAGE_LIMIT, READ_PAGE_MS, BLOCKS_MAX, MARKDOWN_BLOCK_CHARS, type OnceSlack, type OneMessage } from '../post-once.js'
import type { Page, RawMessage } from '../catchup.js'
import type { UploadResult } from '../files.js'

const BOT = { user: 'UBOT', bot_id: 'BBOT' }
const ROOT = '9.000001'

/** A thread as Slack keeps it, through a fake app: each call is recorded, and a post lands in the thread with its metadata. */
function slack(over: { thread?: RawMessage[]; pages?: (cursor?: string) => Page; replies?: () => Promise<Page>; upload?: (names: string[]) => UploadResult; share?: (name: string) => UploadResult; post?: () => Promise<string> } = {}) {
  const thread: RawMessage[] = over.thread ?? [{ ts: ROOT, user: 'UPERSON' }]
  const calls: string[] = []
  const posts: { channel: string; root: string; text: string; message: OneMessage }[] = []
  let n = 0
  const s: OnceSlack = {
    workspaceUrl: 'https://x.slack.com',
    replies: async (channel, ts, cursor) => {
      calls.push(`read:${channel}:${ts}${cursor ? `:${cursor}` : ''}`)
      if (over.replies) return over.replies()
      return over.pages ? over.pages(cursor) : { messages: thread }
    },
    mine: m => m.user === BOT.user || m.bot_id === BOT.bot_id,
    upload: async images => {
      calls.push(`upload:${images.map(f => f.name).join(',')}`)
      return over.upload ? over.upload(images.map(f => f.name)) : { uploaded: images.map(f => ({ name: f.name, id: `F_${f.name}` })), failed: [] }
    },
    // A file shared into the thread lands there as the bot's own message, with no metadata.
    share: async (channel, root, files) => {
      calls.push(`share:${channel}:${root}:${files.map(f => f.name).join(',')}`)
      const r = over.share ? over.share(files[0]!.name) : { uploaded: files.map(f => ({ name: f.name, id: `F_${f.name}` })), failed: [] }
      for (const f of r.uploaded) thread.push({ ts: `${400 + ++n}.000001`, thread_ts: root, ...BOT, files: [{ id: f.id!, name: f.name }] })
      return r
    },
    post: async (channel, root, text, message) => {
      calls.push(`post:${channel}:${root}`)
      if (over.post) return over.post()
      const ts = `${500 + ++n}.000001`
      posts.push({ channel, root, text, message })
      thread.push({ ts, thread_ts: root, ...BOT, metadata: message.metadata, ...(message.reply_broadcast && { subtype: 'thread_broadcast' }) })
      return ts
    },
  }
  return { s, calls, posts, thread }
}

let dir = ''
const file = (name: string) => { const p = join(dir, name); writeFileSync(p, 'bytes'); return p }
// The hold after a post not confirmed is 30 s, and the waits for a picture Slack has not read are seconds: 1 ms here, so a test's NotConfirmed does not hold the next test's call with the same key.
const realTimeout = globalThis.setTimeout
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'post-once-'))
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, ms === NOT_CONFIRMED_HOLD_MS || (PICTURE_WAITS_MS as readonly unknown[]).includes(ms) ? 1 : ms)) as typeof setTimeout
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }); globalThis.setTimeout = realTimeout })

const post = (s: OnceSlack, over: Partial<Parameters<typeof postOnce>[1]> = {}, allowed?: () => boolean) =>
  postOnce(s, { channel: 'C1', root: ROOT, key: 'job-1:v1', text: 'the update', files: [], ...over }, allowed)

describe('a keyed post is one message', () => {
  test('one chat.postMessage into the root: the text in a markdown block, an image block per picture (its file id, its name as alt text), the key in the metadata', async () => {
    const t = slack()
    const r = await post(t.s, { files: [file('step1.png'), file('step2.jpg')] })
    expect(r).toEqual({ ts: '501.000001', permalink: 'https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001', reused: false })
    expect(t.calls).toEqual([`read:C1:${ROOT}`, 'upload:step1.png,step2.jpg', `post:C1:${ROOT}`])
    expect(t.posts).toHaveLength(1)
    expect(t.posts[0]!.message).toEqual({
      text: 'the update',
      blocks: [
        { type: 'markdown', text: 'the update' },
        { type: 'image', slack_file: { id: 'F_step1.png' }, alt_text: 'step1.png' },
        { type: 'image', slack_file: { id: 'F_step2.jpg' }, alt_text: 'step2.jpg' },
      ],
      metadata: { event_type: 'hydra_idem', event_payload: { key: 'job-1:v1' } },
    })
  })

  test('text over 3,000 characters goes on in more markdown blocks of the same message', async () => {
    const t = slack()
    const text = 'para one.\n\n'.repeat(700)   // 7,700 characters
    await post(t.s, { text })
    const blocks = t.posts[0]!.message.blocks
    expect(blocks.length).toBeGreaterThanOrEqual(3)
    expect(blocks.every(b => b.type === 'markdown' && b.text.length <= MARKDOWN_BLOCK_CHARS)).toBe(true)
    expect(t.calls.filter(c => c.startsWith('post:'))).toHaveLength(1)
    // The notification's fallback is the text's start, cut by code points (an emoji is never split).
    expect(t.posts[0]!.message.text).toBe(`${text.slice(0, 149)}…`)
    await post(t.s, { key: 'job-1:v9', text: '🙂'.repeat(200) })
    expect(t.posts[1]!.message.text).toBe(`${'🙂'.repeat(149)}…`)
  })

  test('a fallback that is cut never ends inside a link or a mention: links become their words, and a tag the cut leaves open goes', async () => {
    // A link past the cut: cut through, it left `<` open and Slack stored `&lt;<https://…%7Cthe> test pa…`.
    const sent = '**A correction:** **Bill 2606 has 14 pieces, not 12.** This is a live test of design B, version 2.\nDetails: <https://example.com/design-b|the test page>.'
    expect(fallbackText(sent)).toBe('**A correction:** **Bill 2606 has 14 pieces, not 12.** This is a live test of design B, version 2.\nDetails: the test page.')
    expect(fallbackText(`see [the page](https://example.com/p) now ${'m'.repeat(150)}`)).toStartWith('see the page now m')
    // A mention keeps its form whole, or goes whole.
    const before = 'x'.repeat(140)
    expect(fallbackText(`${before} <@U0123456789> thanks`)).toBe(`${before}…`)
    expect(fallbackText(`${'y'.repeat(130)} <@U0123456789> thanks, all good here`)).toBe(`${'y'.repeat(130)} <@U0123456789> tha…`)
    const t = slack()
    await post(t.s, { text: `${'z'.repeat(140)} <https://example.com/a-very-long-path-that-has-no-label>` })
    expect(t.posts[0]!.message.text).toBe(`${'z'.repeat(140)} https://…`)
  })

  test('the fallback keeps what fits as written, a `<` in prose, and a link with brackets in its address', () => {
    // A post that fits goes out unchanged: its link comes back on a read of `text` (fetch_messages).
    expect(fallbackText('PR ready: <https://github.com/o/r/pull/1|#1>')).toBe('PR ready: <https://github.com/o/r/pull/1|#1>')
    // Only Slack's tags are cut back: a `<` in prose stays.
    const prose = `p99 latency < 5 ms on every node ${'n'.repeat(140)}`
    expect(fallbackText(prose)).toBe(`${Array.from(prose).slice(0, 149).join('')}…`)
    expect(fallbackText(`see [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) ${'w'.repeat(150)}`)).toStartWith('see Foo w')
    // A cut that ends on the `<` of a mention drops it too; an image's markdown is not read as a link.
    expect(fallbackText(`${'a'.repeat(148)}<@U1234567> hi`)).toBe(`${'a'.repeat(148)}…`)
    expect(fallbackText(`![a chart](https://example.com/c.png) ${'q'.repeat(150)}`)).toStartWith('![a chart](https://example.com/c.png) q')
    // A bare link past the cut is its address, cut as words are: never a fallback of just "…".
    const bare = `<https://example.com/${'p'.repeat(200)}>`
    expect(fallbackText(bare)).toBe(`${`https://example.com/${'p'.repeat(200)}`.slice(0, 149)}…`)
  })

  test('a picture Slack has not finished reading: the post is sent again after each wait, and refused with why once the waits run out', async () => {
    const NOT_READY = 'An API error occurred: invalid_blocks ([ERROR] invalid slack file [json-pointer:/blocks/1/slack_file.id/slack_file])'
    let refusals = 2
    const t = slack()
    const real = t.s.post
    t.s.post = async (...a) => { if (refusals-- > 0) { t.calls.push('refused'); throw new Error(NOT_READY) } return real(...a) }
    let asked = 0
    const r = await post(t.s, { files: [file('step1.png')] }, () => { asked++; return true })
    expect(r.reused).toBe(false)
    expect(t.calls).toEqual([`read:C1:${ROOT}`, 'upload:step1.png', 'refused', 'refused', `post:C1:${ROOT}`])
    expect(asked).toBe(3)   // the conversation is asked about before every try
    // Five posts at most (four waits, 15 s), each refused one posting nothing.
    const never = slack({ post: async () => { throw new Error(NOT_READY) } })
    await expect(post(never.s, { key: 'job-1:v2', files: [file('step1.png')] })).rejects.toThrow(`nothing was posted: Slack refused the post (${NOT_READY}); Slack may not have finished reading the pictures after 15 s`)
    expect(never.calls.filter(c => c.startsWith('post:'))).toHaveLength(PICTURE_WAITS_MS.length + 1)
    // Without a picture, or with another refusal, nothing is sent again.
    const once = slack({ post: async () => { throw new Error(NOT_READY) } })
    await expect(post(once.s, { key: 'job-1:v3' })).rejects.toThrow('nothing was posted')
    const other = slack({ post: async () => { throw new Error('An API error occurred: invalid_blocks ([ERROR] must be more than 0 characters)') } })
    await expect(post(other.s, { key: 'job-1:v4', files: [file('step1.png')] })).rejects.toThrow('nothing was posted')
    // An answer that is not a clean refusal may have posted: never sent again, whatever its words.
    const unclear = slack({ post: async () => { throw new Error('A request error occurred: invalid slack file') } })
    await expect(post(unclear.s, { key: 'job-1:v5', files: [file('step1.png')] })).rejects.toBeInstanceOf(NotConfirmed)
    expect([once, other, unclear].map(x => x.calls.filter(c => c.startsWith('post:')).length)).toEqual([1, 1, 1])
  })

  test('the block budget: past 12,000 characters of text, or past 50 blocks with the pictures, is refused before anything is read', async () => {
    expect(textBlocks('x', BLOCKS_MAX - 1)).toEqual(['x'])
    expect(() => textBlocks('x', BLOCKS_MAX)).toThrow('nothing was posted: 1 text blocks and 50 pictures are over the 50 blocks of one message')
    expect(() => textBlocks('para.\n\n'.repeat(1800), 0)).toThrow(/^nothing was posted: the text is \d+ characters in markdown blocks, over the 12000 Slack takes in one message$/)
    expect(() => textBlocks('  ', 0)).toThrow('nothing was posted: the text is empty')
    const t = slack()
    await expect(post(t.s, { text: 'para.\n\n'.repeat(1800) })).rejects.toThrow('over the 12000')
    expect(t.calls).toEqual([])
  })

  test('a picture is known by its extension, in any case', async () => {
    const t = slack()
    await post(t.s, { files: [file('SHOT.PNG')] })
    expect(t.calls).toContain('upload:SHOT.PNG')
  })

  test('a picture that does not upload refuses the post: nothing posted, and the result says a retry uploads again', async () => {
    const t = slack({ upload: names => ({ uploaded: [{ name: names[0]! , id: 'F1' }], failed: [{ name: names[1]!, why: 'An API error occurred: missing_scope', unknown: false }] }) })
    await expect(post(t.s, { files: [file('a.png'), file('b.png')] })).rejects.toThrow('nothing was posted: b.png (An API error occurred: missing_scope) did not upload; what did upload is shared nowhere, and a retry uploads every picture again')
    expect(t.posts).toEqual([])
  })

  test('the conversation moved away while the pictures uploaded: refused, nothing posted', async () => {
    const t = slack()
    await expect(post(t.s, {}, () => false)).rejects.toThrow('nothing was posted: the conversation is no longer yours to answer')
    expect(t.posts).toEqual([])
  })
})

describe('a file that is not a picture goes into the thread, before the text', () => {
  test('each one uploaded into the thread at the root, in the order given and one at a time, after the pictures and before the one message; pictures stay image blocks', async () => {
    const t = slack()
    const r = await post(t.s, { files: [file('import.csv'), file('step1.png'), file('stock.xlsx')] })
    expect(r.reused).toBe(false)
    expect(t.calls).toEqual([`read:C1:${ROOT}`, 'upload:step1.png', `share:C1:${ROOT}:import.csv`, `share:C1:${ROOT}:stock.xlsx`, `post:C1:${ROOT}`])
    expect(t.posts[0]!.message.blocks).toEqual([{ type: 'markdown', text: 'the update' }, { type: 'image', slack_file: { id: 'F_step1.png' }, alt_text: 'step1.png' }])
  })

  test('a keyed repeat finds the message by its key: no file is uploaded again, nothing is posted again', async () => {
    const t = slack()
    const first = await post(t.s, { files: [file('import.csv')] })
    const again = await post(t.s, { files: [file('import.csv')] })
    expect(again).toEqual({ ...first, reused: true })
    expect(t.calls.filter(c => !c.startsWith('read:'))).toEqual([`share:C1:${ROOT}:import.csv`, `post:C1:${ROOT}`])
  })

  test('the first file that does not upload: nothing was posted, and the files after it are not tried', async () => {
    const t = slack({ share: name => ({ uploaded: [], failed: [{ name, why: 'An API error occurred: missing_scope', unknown: false }] }) })
    await expect(post(t.s, { files: [file('a.csv'), file('b.xlsx')] })).rejects.toThrow('nothing was posted: a.csv did not upload (An API error occurred: missing_scope)')
    expect(t.calls).toEqual([`read:C1:${ROOT}`, `share:C1:${ROOT}:a.csv`])
    expect(t.posts).toEqual([])
  })

  test('a later file that does not upload: the text is not posted, and the result names the files already in the thread', async () => {
    const t = slack({ share: name => name === 'b.xlsx' ? { uploaded: [], failed: [{ name, why: 'An API error occurred: file_upload_failed', unknown: false }] } : { uploaded: [{ name, id: 'F1' }], failed: [] } })
    await expect(post(t.s, { files: [file('a.csv'), file('b.xlsx'), file('c.csv')] })).rejects.toThrow('the text was not posted: b.xlsx did not upload (An API error occurred: file_upload_failed); a.csv is in the thread already, and a retry with this idempotency_key uploads it again')
    expect(t.calls.filter(c => c.startsWith('share:'))).toEqual([`share:C1:${ROOT}:a.csv`, `share:C1:${ROOT}:b.xlsx`])
    expect(t.posts).toEqual([])
  })

  test('a file Slack gave no clear answer for may be in the thread: the text is not posted, and the result says to look before a retry', async () => {
    const t = slack({ share: name => ({ uploaded: [], failed: [{ name, why: 'timeout', unknown: true }] }) })
    await expect(post(t.s, { files: [file('a.csv')] })).rejects.toThrow('the text was not posted: a.csv may be in the thread (no clear answer from Slack: timeout); check the thread before a retry with this idempotency_key, which uploads every file again')
    const thrown = slack({ share: () => { throw new Error('A request error occurred: socket hang up') } })
    await expect(post(thrown.s, { files: [file('a.csv')] })).rejects.toThrow('the text was not posted: a.csv may be in the thread (no clear answer from Slack: A request error occurred: socket hang up)')
  })

  test('a share that rejects with a clean refusal (Slack not connected: nothing was sent) is a plain failure, not "may be in the thread"', async () => {
    const t = slack({ share: () => { throw new Error('Slack is not connected') } })
    const err = await post(t.s, { files: [file('a.csv')] }).catch((e: unknown) => e) as Error
    expect(err.message).toBe('nothing was posted: a.csv did not upload (Slack is not connected)')
    expect(err.message).not.toContain('may be in the thread')
  })

  test('Slack refuses the text after the files went in: the result says the text was not posted and which files are in the thread', async () => {
    const t = slack({ post: async () => { throw new Error('An API error occurred: msg_too_long') } })
    await expect(post(t.s, { files: [file('a.csv'), file('b.csv')] })).rejects.toThrow('the text was not posted: Slack refused the post (An API error occurred: msg_too_long); a.csv, b.csv are in the thread already, and a retry with this idempotency_key uploads them again')
  })

  test('the conversation moved away: asked before each file and before the post; no file goes in once it is not yours', async () => {
    const before = slack()
    await expect(post(before.s, { files: [file('a.csv')] }, () => false)).rejects.toThrow('nothing was posted: the conversation is no longer yours to answer')
    expect(before.calls.some(c => c.startsWith('share:'))).toBe(false)
    let asked = 0
    const between = slack()
    await expect(post(between.s, { files: [file('a.csv'), file('b.csv')] }, () => ++asked < 2)).rejects.toThrow('the text was not posted: the conversation is no longer yours to answer; a.csv is in the thread already')
    expect(between.calls.filter(c => c.startsWith('share:'))).toEqual([`share:C1:${ROOT}:a.csv`])
  })
})

describe('broadcast', () => {
  test('the one message carries reply_broadcast: shown in the channel too; without broadcast it carries none', async () => {
    const t = slack()
    await post(t.s, { broadcast: true })
    await post(t.s, { key: 'job-1:v2' })
    expect(t.posts.map(p => p.message.reply_broadcast)).toEqual([true, undefined])
    expect('reply_broadcast' in t.posts[1]!.message).toBe(false)
  })

  test('a keyed repeat finds the message by its key: nothing is posted, so nothing is broadcast again', async () => {
    const t = slack()
    await post(t.s, { broadcast: true, files: [file('import.csv')] })
    expect((await post(t.s, { broadcast: true, files: [file('import.csv')] })).reused).toBe(true)
    expect(t.posts).toHaveLength(1)
    expect(t.calls.filter(c => c.startsWith('share:'))).toHaveLength(1)
  })

  test('the result says the post is in the channel: when sent with reply_broadcast, or found as a thread_broadcast; a post found in the thread only says not', async () => {
    const t = slack()
    expect(await post(t.s, { broadcast: true })).toMatchObject({ reused: false, broadcast: true })
    expect(await post(t.s, { broadcast: true })).toMatchObject({ reused: true, broadcast: true })
    // An earlier post with the key went into the thread only (a daemon that dropped broadcast): found, and not called a broadcast.
    expect('broadcast' in await post(t.s, { key: 'job-1:v2' })).toBe(false)
  })

  test('broadcast asked and the post found by its key is in the thread only: it fails, with the link, saying the key is used and a new key is needed; nothing is posted', async () => {
    const t = slack()
    const first = await post(t.s, { key: 'job-1:v2' })
    await expect(post(t.s, { key: 'job-1:v2', broadcast: true })).rejects.toThrow(`nothing was posted: broadcast was asked, but the post this idempotency_key found is in the thread only, not the channel: ${first.permalink}; the key is used, so a retry with it finds this post and does not broadcast: use a new key to broadcast`)
    expect(t.posts).toHaveLength(1)
    // Not asked: the same find is a plain reuse.
    expect(await post(t.s, { key: 'job-1:v2' })).toMatchObject({ reused: true })
  })

  test("a held post's late copy (the section layout) never carries reply_broadcast", async () => {
    const t = slack()
    await post(t.s, { section: { blockId: 'held-1' }, broadcast: true })
    expect('reply_broadcast' in t.posts[0]!.message).toBe(false)
  })
})

describe('the one read of the thread', () => {
  test('the ts must be the thread root: a reply inside a thread is refused, naming the root, and nothing is uploaded or posted', async () => {
    // Slack lists the root first, whichever message of the thread is asked for.
    const t = slack({ thread: [{ ts: ROOT, thread_ts: ROOT }, { ts: '9.000002', thread_ts: ROOT }] })
    await expect(post(t.s, { root: '9.000002', files: [file('a.png')] })).rejects.toThrow("nothing was posted: 9.000002 is a reply inside the thread of 9.000001; give the thread's root ts (9.000001)")
    // A reply returned first (any other shape) is refused the same way.
    const odd = slack({ thread: [{ ts: '9.000002', thread_ts: ROOT }] })
    await expect(post(odd.s, { root: '9.000002' })).rejects.toThrow('9.000002 is a reply inside the thread of 9.000001')
    for (const x of [t, odd]) expect(x.calls.filter(c => !c.startsWith('read:'))).toEqual([])
    // A root with replies, and one with none, are roots.
    expect((await post(slack({ thread: [{ ts: ROOT, thread_ts: ROOT }] }).s)).reused).toBe(false)
    expect((await post(slack({ thread: [{ ts: ROOT }] }).s)).reused).toBe(false)
    await expect(post(slack({ thread: [] }).s)).rejects.toThrow(`nothing was posted: message ${ROOT} is not in C1`)
  })

  test('found by its key on this app\'s bot\'s message: reused, nothing uploaded or posted, the same link back', async () => {
    const t = slack()
    const first = await post(t.s, { files: [file('a.png')] })
    const again = await post(t.s, { files: [file('a.png')] })
    expect(again).toEqual({ ...first, reused: true })
    expect(t.calls.filter(c => !c.startsWith('read:'))).toEqual(['upload:a.png', `post:C1:${ROOT}`])
    // Another key is another post.
    expect((await post(t.s, { key: 'job-1:v2' })).reused).toBe(false)
  })

  test('the key on someone else\'s message, or in another event type, is not this post', async () => {
    const t = slack({ thread: [
      { ts: ROOT },
      { ts: '9.000005', thread_ts: ROOT, user: 'UOTHER', bot_id: 'BOTHER', metadata: idemMetadata('job-1:v1') },
      { ts: '9.000006', thread_ts: ROOT, ...BOT, metadata: { event_type: 'other', event_payload: { key: 'job-1:v1' } } },
    ] })
    expect((await post(t.s)).reused).toBe(false)
  })

  test('a read that cannot finish refuses with nothing posted: past the pages it reads, an error, a bot not in the channel (invite it)', async () => {
    const long = slack({ pages: cursor => ({ messages: cursor ? [{ ts: '9.000009', thread_ts: ROOT }] : [{ ts: ROOT, thread_ts: ROOT }], next: 'more' }) })
    await expect(post(long.s)).rejects.toThrow(`nothing was posted: the thread of ${ROOT} is longer than the ${READ_PAGES} pages hydra reads for a key`)
    expect(long.calls).toHaveLength(READ_PAGES)
    const err = slack({ replies: () => Promise.reject(new Error('An API error occurred: ratelimited')) })
    await expect(post(err.s)).rejects.toThrow(`nothing was posted: hydra could not read the thread of ${ROOT} to look for an earlier post with this idempotency_key (An API error occurred: ratelimited)`)
    const out = slack({ replies: () => Promise.reject(new Error('An API error occurred: not_in_channel')) })
    await expect(post(out.s)).rejects.toThrow('(An API error occurred: not_in_channel: invite the bot to the channel)')
    for (const x of [long, err, out]) expect(x.calls.filter(c => !c.startsWith('read:'))).toEqual([])
  })

  test('a read that does not answer in time (the reading client waits out rate limits) is refused, so nothing waits on it to post', async () => {
    const realSetTimeout = realTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms === READ_PAGE_MS ? 1 : ms)) as typeof setTimeout
    try {
      const slow = slack({ replies: () => new Promise<Page>(r => realSetTimeout(() => r({ messages: [{ ts: ROOT }] }), 200)) })
      await expect(post(slow.s)).rejects.toThrow(`nothing was posted: hydra could not read the thread of ${ROOT} to look for an earlier post with this idempotency_key (timeout)`)
      expect(slow.posts).toEqual([])
    } finally { globalThis.setTimeout = realSetTimeout }
  })

  test('the key found on a later page', async () => {
    const t = slack({ pages: cursor => cursor ? { messages: [{ ts: '9.000300', thread_ts: ROOT, ...BOT, metadata: idemMetadata('job-1:v1') }] } : { messages: [{ ts: ROOT, thread_ts: ROOT }], next: 'p2' } })
    expect(await post(t.s)).toMatchObject({ ts: '9.000300', reused: true })
    expect(t.calls).toEqual([`read:C1:${ROOT}`, `read:C1:${ROOT}:p2`])
  })

  test('a post made by the code this replaces (its first part keyed, more parts and files after) is found by its first part and reused as it is', async () => {
    const t = slack({ thread: [
      { ts: ROOT, thread_ts: ROOT, user: 'UPERSON' },
      { ts: '400.000001', thread_ts: ROOT, ...BOT, text: 'part one', metadata: { event_type: 'hydra_idem', event_payload: { key: 'job-1:v1' } } },
      { ts: '400.000002', thread_ts: ROOT, ...BOT, text: 'part two' },
      { ts: '400.000003', thread_ts: ROOT, ...BOT, files: [{ id: 'F9', name: 'step1.png' }] },
    ] })
    expect(await post(t.s, { files: [file('step1.png')] })).toEqual({ ts: '400.000001', permalink: 'https://x.slack.com/archives/C1/p400000001?thread_ts=9.000001', reused: true })
    expect(t.posts).toEqual([])
  })
})

describe('outcomes', () => {
  test('two calls with one key at once: the second waits for the first, reads its post, and posts nothing', async () => {
    const t = slack()
    const [a, b] = await Promise.all([post(t.s), post(t.s)])
    expect([a.reused, b.reused].sort()).toEqual([false, true])
    expect(t.posts).toHaveLength(1)
  })

  test('the post sent with no clear answer (a timeout) is not confirmed; a refusal Slack gave is "nothing was posted"', async () => {
    const lost = slack({ post: () => Promise.reject(new Error('timeout')) })
    const err = await post(lost.s).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NotConfirmed)
    expect((err as Error).message).toBe('not confirmed: Slack may have posted it (timeout); a retry with the same idempotency_key finds it once Slack has it (wait a minute to be sure)')
    // Files in the thread already: if the post never landed, the retry uploads them again, and says so here as notPosted does.
    const withFiles = slack({ post: () => Promise.reject(new Error('timeout')) })
    const late = await post(withFiles.s, { files: [file('a.csv'), file('b.csv')] }).catch((e: unknown) => e)
    expect(late).toBeInstanceOf(NotConfirmed)
    expect((late as Error).message).toBe('not confirmed: Slack may have posted it (timeout); a retry with the same idempotency_key finds it once Slack has it (wait a minute to be sure); if it never landed, that retry uploads a.csv, b.csv again (they are in the thread already)')
    const refused = slack({ post: () => Promise.reject(new Error('An API error occurred: invalid_blocks')) })
    const r = await post(refused.s).catch((e: unknown) => e)
    expect(r).not.toBeInstanceOf(NotConfirmed)
    expect((r as Error).message).toBe('nothing was posted: Slack refused the post (An API error occurred: invalid_blocks)')
  })

  test('a post not confirmed that Slack takes a moment later: the next call with its key waits before it reads, finds it, and posts nothing', async () => {
    const realSetTimeout = realTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms === NOT_CONFIRMED_HOLD_MS ? 100 : ms)) as typeof setTimeout
    try {
      let n = 0
      const t: ReturnType<typeof slack> = slack({ post: () => {
        const ts = `${500 + ++n}.000001`
        const late = { ts, thread_ts: ROOT, ...BOT, metadata: idemMetadata('job-1:v1') }
        if (n === 1) { realSetTimeout(() => t.thread.push(late), 50); return Promise.reject(new Error('timeout')) }
        t.thread.push(late); return Promise.resolve(ts)
      } })
      const [a, b] = await Promise.allSettled([post(t.s), post(t.s)])
      expect(a.status === 'rejected' && a.reason).toBeInstanceOf(NotConfirmed)
      expect(b).toEqual({ status: 'fulfilled', value: { ts: '501.000001', permalink: 'https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001', reused: true } })
      expect(t.thread.filter(m => m.metadata)).toHaveLength(1)
    } finally { globalThis.setTimeout = realSetTimeout }
  })

  test('the key: one line, trimmed, at most 200 characters', () => {
    expect(checkKey('job-113:v2')).toBe('job-113:v2')
    for (const bad of ['', ' k', 'k ', 'a\nb', 'x'.repeat(201), 7]) expect(() => checkKey(bad)).toThrow('nothing was posted: idempotency_key must be one line')
  })
})

describe("one app's Slack, for a keyed post", () => {
  const calls: unknown[] = []
  const d = (view: { botUserId: string; botId?: string; workspaceUrl?: string } | null, connected = true) => ({
    view: () => view,
    api: () => connected ? { history: async () => ({ messages: [] }), replies: async (a: unknown) => { calls.push(a); return { messages: [] } } } : null,
    upload: async (...a: unknown[]) => { calls.push(a); return { uploaded: [], failed: [] } },
    post: async () => '1.000001',
  })
  test('reads as the bot only, from the root, Slack\'s most messages a page, with its metadata; its bot is known by user or bot id; refused while not connected or with no workspace address', async () => {
    const s = onceSlack(d({ botUserId: 'UBOT', botId: 'BBOT', workspaceUrl: 'https://x.slack.com' }), 'default')
    await s.replies('C1', ROOT, 'c2')
    expect(calls).toEqual([{ channel: 'C1', ts: ROOT, oldest: ROOT, inclusive: true, limit: READ_PAGE_LIMIT, botOnly: true, cursor: 'c2' }])
    expect(READ_PAGE_LIMIT).toBe(1000)
    expect([s.mine({ user: 'UBOT' }), s.mine({ bot_id: 'BBOT' }), s.mine({ user: 'UOTHER', bot_id: 'BOTHER' }), s.mine({})]).toEqual([true, true, false, false])
    // With no bot id known, a message with no bot id is not taken for its bot's.
    expect(onceSlack(d({ botUserId: 'UBOT', workspaceUrl: 'https://x.slack.com' }), 'default').mine({ user: 'UPERSON' })).toBe(false)
    expect(() => onceSlack(d(null), 'sales')).toThrow('nothing was posted: Slack is not connected for app sales')
    expect(() => onceSlack(d({ botUserId: 'U' }, false), 'sales')).toThrow('nothing was posted: Slack is not connected for app sales')
    expect(() => onceSlack(d({ botUserId: 'U' }), 'sales')).toThrow('nothing was posted: Slack gave app sales no workspace address')
  })
  test('pictures upload shared nowhere; other files upload into the thread at the root, through the same app', async () => {
    calls.length = 0
    const s = onceSlack(d({ botUserId: 'UBOT', workspaceUrl: 'https://x.slack.com' }), 'sales')
    const f = [{ path: '/a', name: 'a.csv', size: 1 }]
    await s.upload(f)
    await s.share('C1', ROOT, f)
    expect(calls).toEqual([[undefined, undefined, f, 'sales'], ['C1', ROOT, f, 'sales']])
  })
})
