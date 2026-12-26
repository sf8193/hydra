// An agy session that ran out of quota, from the state file agy's hook writes to the board a person reads.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { __test as dashboard } from '../../app/dashboard.js'
import { agyStateDir, agyStateFile } from '../../engines/agy-session.js'
import { discordHomePages, onYouFits } from '../../gateways/discord-home.js'
import { engines } from '../../sessions/engine-instances.js'
import { transport } from '../../sessions/bridge-transport.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { SESSIONS_LAYOUT } from '../../shared/home-layout.js'

afterEach(() => rmSync(agyStateDir(), { recursive: true, force: true }))

// Guards: a session that stopped halfway on an empty quota read as idle, or as waiting on the operator, on Discord and Slack.
test('out of quota shows as Usage limit until the reset, before anything it asked', async () => {
  const s = { sessionId: 'q1', tmuxName: 'agy-q1', topic: 't', threadId: '123', createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'agy', sessionType: 'thread_owner', adapter: engines.agy } as unknown as SessionInfo
  mkdirSync(agyStateDir(), { recursive: true })
  const stopped = (error?: string) => writeFileSync(agyStateFile('q1'), JSON.stringify({ conversationId: 'c', transcriptPath: '/none', live: 'idle', backgroundWork: false, ...(error && { error }) }))
  const has = spyOn(transport, 'has').mockReturnValue(true)
  const status = async () => (await dashboard!.rowsOf([{ ...s, attentionAt: Date.now() }], 5, new Map())).rows[0]!
  try {
    stopped('Individual quota reached. Resets in 2h0m0s.')
    const row = await status()
    expect(row).toMatchObject({ status: 'out_of_usage', actionable: false })
    const board = dashboard!.buildBoard([row], 0, [], { layout: SESSIONS_LAYOUT, fits: onYouFits } as never)
    expect(JSON.stringify(discordHomePages(board))).toContain('Usage limit')
    const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000)
    utimesSync(agyStateFile('q1'), threeHoursAgo, threeHoursAgo)   // when it stopped, which the two hours count from
    expect((await status()).status).toBe('needs_you')
    stopped()
    expect((await status()).status).toBe('needs_you')
  } finally { has.mockRestore() }
})
