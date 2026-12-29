import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { sessionsOf } from '../../app/web-sessions.js'
import { claudeConfigDir } from '../../shared/constants.js'
import { DEFAULT_SESSION_CHANNEL } from '../../infra/config.js'
import { mainTmux } from '../../sessions/main.js'

const nextPoll = () => new Promise<void>(r => setTimeout(r, 0))

// Each read is its own poll, as in the daemon: the status folder is read once per synchronous run.
test('main keeps every conversation over /clear, read again and again', async () => {
  const dir = join(claudeConfigDir(), 'sessions'), file = join(dir, 'spec-main.json'); mkdirSync(dir, { recursive: true })
  const now = (sessionId: string) => writeFileSync(file, JSON.stringify({ sessionId, status: 'idle', pid: process.pid, tmux: `${mainTmux()}:@1.%1` }))
  try {
    for (const id of ['one', 'two', 'three']) { now(id); sessionsOf(DEFAULT_SESSION_CHANNEL); await nextPoll() }
    expect(sessionsOf(DEFAULT_SESSION_CHANNEL).map(r => r.claudeSessionId)).toEqual(['one', 'two', 'three'])
  } finally { rmSync(file, { force: true }) }
})
