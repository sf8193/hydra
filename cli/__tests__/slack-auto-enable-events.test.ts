import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fakeSlack } from '../../connectors/slack/__tests__/fake-slack-config.js'
import { InputClosedError } from '../init.js'
import { slackCommand } from '../slack.js'
import { autoEnableEvents } from '../slack-auto-enable-events.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

async function hand(typed: string | Error, slack = fakeSlack()) {
  const stateDir = mkdtempSync(join(tmpdir(), 'slack-auto-enable-'))
  dirs.push(stateDir)
  const out: string[] = []
  const asked: { secret?: boolean }[] = []
  const code = await autoEnableEvents({ stateDir, fetch: slack.fetch as never, close: () => {}, log: l => out.push(l), error: l => out.push(l), ask: async (_q, o) => { asked.push(o ?? {}); if (typed instanceof Error) throw typed; return typed } })
  return { code, out: out.join('\n'), asked, slack, file: join(stateDir, 'slack-config-token.json') }
}

test('a refresh token is renewed on the spot and kept, unseen, at 0600; it says how to turn this off', async () => {
  const r = await hand('xoxe-1-FIRST')
  expect(r.code).toBe(0)
  expect(r.asked).toEqual([{ secret: true }])
  expect(JSON.parse(readFileSync(r.file, 'utf8'))).toMatchObject({ refreshToken: 'xoxe-1-NEXT1' })
  expect(statSync(r.file).mode & 0o777).toBe(0o600)
  expect(r.out).toContain(`To turn this off, delete ${r.file}`)
  expect(r.out).not.toMatch(/FIRST|NEXT|ACCESS/)
})

test('a wrong token, the access token, one Slack refuses, or none: said plainly, nothing saved', async () => {
  const timedOut = fakeSlack()
  timedOut.fail['tooling.tokens.rotate'] = 'hang'
  for (const [typed, says, slack] of [
    ['xoxb-1-BOT', 'it starts with xoxe-', undefined],
    ['xoxe.xoxp-1-ACCESS', 'that is the access token', undefined],
    ['xoxe-1-OLD', 'that token was not taken: Slack answered "invalid_refresh_token" to tooling.tokens.rotate', undefined],
    ['xoxe-1-FIRST', 'that token could not be checked: no answer from Slack', timedOut],
    [new InputClosedError(), 'no token was given', undefined],
  ] as const) {
    const r = await hand(typed, slack)
    expect(r.code).toBe(1)
    expect(r.out).toContain(says)
    expect(r.out).not.toMatch(/xoxe-1|ACCESS|-BOT/)
    expect(existsSync(r.file)).toBe(false)
  }
})

test('a token given as an argument is refused, and not repeated', async () => {
  const said: string[] = []
  const was = console.error
  console.error = (l: string) => { said.push(l) }
  try { expect(await slackCommand(['auto-enable-events', 'xoxe-1-SECRET'], '/nowhere')).toBe(1) } finally { console.error = was }
  expect(said.join('\n')).toContain('never pass it as an argument')
  expect(said.join('\n')).not.toContain('SECRET')
})
