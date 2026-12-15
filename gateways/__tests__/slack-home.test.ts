import { describe, expect, test } from 'bun:test'
import { slackHomeBlocks } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { CASES, NOW } from './fixtures/home-board-cases.js'
import golden from './fixtures/slack-home.golden.json'

const TAB_ROWS = 25

// Guards: the board model changing what the Slack Home tab shows. slack-home.golden.json is what the dashboard published for each case
// before the model existed, when it wrote Block Kit itself; drawn from the model, every case is the same, byte for byte.
describe('the Slack Home tab, drawn from the board, is what the dashboard wrote before', () => {
  for (const c of CASES) {
    test(c.name, () => {
      const board = dashboardTest!.buildBoard(c.sessions.slice(0, TAB_ROWS) as never, Math.max(0, c.sessions.length - TAB_ROWS), c.recent, c.opts?.title, NOW)
      expect(JSON.stringify(slackHomeBlocks(board), null, 1)).toBe(JSON.stringify((golden as Record<string, unknown>)[c.name], null, 1))
    })
  }
})
