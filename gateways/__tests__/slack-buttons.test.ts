// A Slack button message: text a session wrote can't ping a channel or show a link label that isn't there, and no block is too long for Slack.
import { describe, expect, test } from 'bun:test'
import { SLACK_SECTION_MAX, slackButtonBlocks, slackButtonMessage, slackUnescape } from '../slack-buttons.js'

const texts = (blocks: Array<Record<string, unknown>>) => blocks.map(b => b.type === 'section'
  ? (b.text as { text: string }).text
  : b.type === 'rich_text' ? ((b.elements as any[])[0].elements[0].text as string) : '')

describe('a button message on Slack', () => {
  const DIFF = '📝 change by `wren` `<!here>`\n```diff\n+note = "<!channel> see <https://evil.example|the docs>"\n```\n✅ Applied, approved by <@U0OPS>.'
  const msg = slackButtonMessage(DIFF, [{ id: 'cfgprop:approve:0123456789', label: 'Approve', style: 'success' }])

  test('a diff goes out as preformatted rich text, whose text Slack never parses', () => {
    const pre = msg.blocks.find(b => b.type === 'rich_text') as any
    expect(pre.elements[0].type).toBe('rich_text_preformatted')
    expect(pre.elements[0].elements[0]).toEqual({ type: 'text', text: '+note = "<!channel> see <https://evil.example|the docs>"' })
  })

  test('no mrkdwn text holds a live <!channel>, <!here> or <url|label>; hydra\'s own mention of the clicker stays live', () => {
    const mrkdwn = msg.blocks.filter(b => b.type === 'section').map(b => (b.text as { text: string }).text).join('\n')
    expect(mrkdwn).not.toMatch(/<!|<https?:/)
    expect(mrkdwn).toContain('`&lt;!here&gt;`')
    expect(mrkdwn).toContain('<@U0OPS>')
    expect(msg.text).not.toMatch(/<[!@h]/) // the fallback text (notifications) is escaped whole
    expect(msg.blocks.at(-1)!.type).toBe('actions')
  })

  test('a click reads back the text as hydra wrote it, so the update that adds the outcome is built from the same text', () => {
    expect(slackUnescape(msg.text)).toBe(DIFF)
    expect(slackButtonBlocks(slackUnescape(msg.text))).toEqual(slackButtonBlocks(DIFF))
  })

  test(`no block holds more than ${SLACK_SECTION_MAX} characters, prose or code`, () => {
    const long = Array.from({ length: 120 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
    const blocks = slackButtonBlocks(`${long}\n\`\`\`diff\n${long}\n\`\`\``)
    for (const t of texts(blocks)) expect(t.length).toBeLessThanOrEqual(SLACK_SECTION_MAX)
    expect(blocks.filter(b => b.type === 'section').length).toBeGreaterThan(1)
    expect(blocks.filter(b => b.type === 'rich_text').length).toBeGreaterThan(1)
    expect(texts(blocks.filter(b => b.type === 'rich_text')).join('')).toBe(long)
  })
})

test('a decision card keeps hydra\'s own clock time live and turns markdown bold into mrkdwn bold', () => {
  const card = (t: string) => (slackButtonMessage(t, undefined, true).blocks[0] as { text: { text: string } }).text.text
  expect(card('☑️ **Resolve it?**\n⏳ Expires <!date^1765584000^{time}|04:00 UTC> <b>x</b> **a** `**code**`')).toBe('☑️ *Resolve it?*\n⏳ Expires <!date^1765584000^{time}|04:00 UTC> &lt;b&gt;x&lt;/b&gt; *a* `**code**`')
  // Bold around a code span or a mention is bold too.
  expect(card('☑️ **Merge `main` now?**')).toBe('☑️ *Merge `main` now?*')
  expect(card('**Ask <@U0ABC> & go**')).toBe('*Ask <@U0ABC> &amp; go*')
})

// Guards: the permission Details view runs a tool's raw input through a button message, and the operator approves what it shows.
test('a message that is not a card shows its text exactly: no bold rewrite, no live date', () => {
  const plain = (t: string) => (slackButtonMessage(t).blocks[0] as { text: { text: string } }).text.text
  expect(plain('Permission: Bash\ninput_preview:\nls **/a **/b')).toBe('Permission: Bash\ninput_preview:\nls **/a **/b')
  expect(plain('echo <!date^1765584000^{time}|x> <@U0ABC>')).toBe('echo &lt;!date^1765584000^{time}|x&gt; <@U0ABC>')
})

// Guards: a piece of a card left with only hydra's marks after the cut was posted as a section with no text, which Slack refuses.
test('a card whose last piece is only a custom :name: after a closing fence posts no empty section', () => {
  const blocks = slackButtonBlocks('```\nls\n``` :myemoji:', undefined, true) as any[]
  expect(blocks.some(b => b.type === 'section' && b.text.text === '')).toBe(false)
  expect(blocks.map(b => b.type)).toEqual(['rich_text'])
})

// Guards: a code piece that begins mid-line is cut as a section's is, and came out as a preformatted block with no text.
test('a card whose code piece is only a custom :name: posts no empty preformatted block', () => {
  const blocks = slackButtonBlocks('q\n```:myemoji:```', undefined, true) as any[]
  const texts = blocks.flatMap(b => b.type === 'rich_text' ? b.elements.flatMap((e: any) => e.elements.map((x: any) => x.text)) : [])
  expect(texts.includes('')).toBe(false)
})

// Hydra's mark rules are for its decision cards: any other button message (a permission's details) is shown whole, so the operator approves what they see.
test('a button message that is not a decision card keeps a leading :name: across a hard split, and a card loses it', () => {
  const text = 'a'.repeat(SLACK_SECTION_MAX) + ':8080: open'
  const shown = (card: boolean) => slackButtonBlocks(text, undefined, card).map((b: any) => b.text?.text ?? '').join('|')
  expect(shown(false)).toContain(`|:8080: open`)
  expect(shown(true)).not.toContain(':8080:')
})
