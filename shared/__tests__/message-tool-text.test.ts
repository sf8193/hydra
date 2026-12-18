// What the tools that write a message tell the session. A session searching for a Slack edit read edit_message as Discord-only and told
// the operator it could not edit their message; another sent the operator's Slack text back as it read it, and its bold turned italic.
import { describe, expect, test } from 'bun:test'
import { MESSAGE_TEXT_FORMAT, UNIVERSAL_TOOLS } from '../tool-definitions.js'

const tool = (name: string) => UNIVERSAL_TOOLS.find(t => t.name === name)!.description

describe('the tools that write a message say what their text is', () => {
  test("edit_message says first that it edits the operator's own Slack message, and to edit their post, not draft a second copy", () => {
    expect(tool('edit_message')).toStartWith("Edit a message: one you posted, or on Slack the operator's own by its link.")
    expect(tool('edit_message')).toContain('never post or draft a second copy of it')
  })

  test('reply and edit_message both say their text is standard Markdown, and how to send back text read from Slack', () => {
    for (const name of ['reply', 'edit_message']) expect(tool(name), name).toContain(MESSAGE_TEXT_FORMAT)
    expect(MESSAGE_TEXT_FORMAT).toContain('rewrite *bold* as **bold** and <url|text> as [text](url)')
  })
})
