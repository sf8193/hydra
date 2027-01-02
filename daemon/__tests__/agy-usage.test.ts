import { test, expect, afterEach, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BridgeTransport } from '../../sessions/bridge-transport.js'
import { AgyEngine, AGY_API_KEY_FILE } from '../../engines/agy-engine.js'
import { agyUsage } from '../../engines/agy-usage.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'

const T0 = Date.UTC(2026, 11, 26, 22)
const MIN = 60_000
const answer = (...groups: [string, object[]][]) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: groups.map(([name, buckets]) => ({ name, buckets })) } } })
const weekly = (remaining_fraction: number, reset_time = '2027-01-02T05:47:50Z') => ({ id: 'gemini-weekly', window: 'weekly', remaining_fraction, reset_time })
const settle = () => new Promise(done => setImmediate(done))
const at = (ms: number) => setSystemTime(new Date(T0 + ms))

afterEach(() => { setSystemTime() })

// Guards: a process started for every request, or a page waiting on agy.
test('one ask at a time, answered from the last reading', async () => {
  let asks = 0, answerIt = (_: string) => {}
  const read = agyUsage(() => false, () => { asks++; return new Promise<string>(done => { answerIt = done }) })
  at(0)
  expect(read()).toEqual([])
  expect(read()).toEqual([])
  expect(asks).toBe(1)
  answerIt(answer(['Gemini Models', [weekly(0)]]))
  await settle()
  at(4 * MIN)
  expect(read()).toEqual([{ label: 'Antigravity subscription, weekly', left: 0, resets: '2027-01-02T05:47:50Z', at: T0 }])
  expect(asks).toBe(1)
  at(5 * MIN)
  read()
  expect(asks).toBe(2)
})

// Guards: the line flickering on one failed ask, an old figure shown for good, or a window shown after it reset.
test('a failed ask keeps the line until the reading is old; a reset window goes', async () => {
  let keyed = false
  let out: string | undefined = answer(['Gemini Models', [weekly(0.625), { ...weekly(0.5, new Date(T0 + 2 * MIN).toISOString()), window: '5-hour' }]], ['Other', [weekly(1)]])
  const read = agyUsage(() => keyed, async () => out)
  at(0)
  read()
  await settle()
  at(MIN)
  expect(read().map(l => [l.label, l.left])).toEqual([['Antigravity subscription, weekly (Gemini Models)', 62.5], ['Antigravity subscription, 5-hour (Gemini Models)', 50], ['Antigravity subscription, weekly (Other)', 100]])
  keyed = true
  expect(read().map(l => l.unused)).toEqual(Array(3).fill('sessions here use the API key'))
  keyed = false
  expect(read().some(l => 'unused' in l)).toBe(false)
  for (const [ms, failed] of [[6 * MIN, undefined], [12 * MIN, 'error: usage is not available'], [18 * MIN, JSON.stringify({ ...JSON.parse(answer(['Gemini Models', []])), status: 'ERROR' })]] as const) {
    out = failed
    at(ms)
    read()
    await settle()
    expect(read().map(l => l.left)).toEqual([62.5, 100])
  }
  at(30 * MIN)
  expect(read()).toEqual([])
})

// Guards: the engine no longer reading agy, asking with the hydra's API key, or not marking a figure its key sessions don't draw on.
test('the engine reads agy\'s own answer, without the API key, and says its key sessions do not use it', async () => {
  at(0)
  const bin = join(mkdtempSync(join(tmpdir(), 'agy-usage-')), 'agy')
  writeFileSync(bin, `#!/bin/sh\n[ -z "$GEMINI_API_KEY" ] && [ "$AGY_CLI_DISABLE_AUTO_UPDATE" = 1 ] && [ "$(basename "$PWD")" = agy-usage ] && echo '${answer(['Gemini Models', [weekly(0.25)]])}'\n`, { mode: 0o755 })
  const was = { bin: process.env.HYDRA_AGY_BIN, key: process.env.GEMINI_API_KEY }
  process.env.HYDRA_AGY_BIN = bin
  process.env.GEMINI_API_KEY = 'not-a-key'
  writeFileSync(AGY_API_KEY_FILE, 'not-a-key', { mode: 0o600 })
  try {
    const engine = new AgyEngine(new ClaudeEngine(new BridgeTransport()))
    engine.limits()
    for (let i = 0; i < 200 && !engine.limits().length; i++) await Bun.sleep(25)
    expect(engine.limits()).toMatchObject([{ left: 25, unused: 'sessions here use the API key' }])
  } finally {
    rmSync(AGY_API_KEY_FILE, { force: true })
    for (const [name, value] of [['HYDRA_AGY_BIN', was.bin], ['GEMINI_API_KEY', was.key]] as const) value === undefined ? delete process.env[name] : process.env[name] = value
  }
})
