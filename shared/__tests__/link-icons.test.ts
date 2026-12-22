// A link's icon: a kind with one draws it before the link and no ↗; any other link keeps its name, with ↗ when it is a direct link.
import { afterEach, describe, expect, test } from 'bun:test'
import { linkFace, registerLinkIcons } from '../link-icons.js'
import { linkKind, linkLabel } from '../home-board.js'

const md = (url: string) => (t: string) => `[${t}](<${url}>)`
const face = (url: string, direct = true) => linkFace({ url, label: linkLabel(url) }, direct, md(url))
const SLACK = 'https://acme.slack.com/archives/C1/p2'
const TASK = 'https://ops.example.com/maintenance_tasks/ui/tasks/CatchUp'
const PR = 'https://github.com/acme/app/pull/12'

afterEach(() => registerLinkIcons(() => undefined))

describe('linkFace', () => {
  test('the kinds: Slack and a maintenance task; a Discord thread or a PR is neither', () => {
    expect([SLACK, TASK, 'https://discord.com/channels/1/2/3', PR].map(linkKind)).toEqual(['slack', 'task', undefined, undefined])
  })
  test('defaults: 🔗 Slack and ⚙️ task, before the link and no ↗; any other keeps ↗ as a direct link and nothing in a list', () => {
    expect(face(SLACK)).toBe(`🔗 [Slack](<${SLACK}>)`)
    expect(face(TASK)).toBe(`⚙️ [task](<${TASK}>)`)
    expect(face(PR)).toBe(`[PR #12 ↗](<${PR}>)`)
    expect(face(PR, false)).toBe(`[PR #12](<${PR}>)`)
    expect(face(SLACK, false)).toBe(`🔗 [Slack](<${SLACK}>)`)
  })
  test('the config overrides a kind; a kind it leaves out keeps its default', () => {
    registerLinkIcons(() => ({ slack: '💬' }))
    expect(face(SLACK)).toBe(`💬 [Slack](<${SLACK}>)`)
    expect(face(TASK)).toBe(`⚙️ [task](<${TASK}>)`)
    registerLinkIcons(() => ({ task: '🛠️' }))
    expect(face(TASK)).toBe(`🛠️ [task](<${TASK}>)`)
  })
})
