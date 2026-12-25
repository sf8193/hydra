import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { noteReportOwed, notePendingReply, _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { _latestSettled, _resetLatestStatusForTesting, postLatestStatus } from '../../app/latest-status.js'
import { readLastTurnWasTimer, scanTimerTurn } from '../../engines/claude-transcript.js'
import { claudeEngine } from '../../sessions/engine-instances.js'
import { getToolsForSession } from '../../sessions/tool-surface.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'

const real = { send: gateway.send, delete: gateway.delete }
const session = (id: string, over: Partial<SessionInfo> = {}, parent = 'mine') => {
  registry.set(id, { sessionId: id, tmuxName: id, threadId: `${id}-thread`, engine: 'claude', sessionType: 'thread_owner', adapter: {} as SessionInfo['adapter'], ...over } as SessionInfo)
  threadRegistry.set(`${id}-thread`, { threadId: `${id}-thread`, parentChannelId: parent, sessionHistory: [] } as never)
}
const place = (allow: 'anyone' | string[]) => ({ access: { allow, mention: false } })
const offered = (id: string) => getToolsForSession(id).some(t => t.name === 'report_unposted')
const on = () => _setHydraConfigForTesting({
  ...currentHydraConfig(), latestStatus: true, operator: 'op',
  people: { op: { id: 'op', name: 'op', roles: [], addresses: ['discord:1'] } }, channels: { 'discord:mine': place(['op']), 'discord:shared': place('anyone'), 'discord:other': place('anyone') },
} as never)
afterEach(() => { _resetReplyGuardForTesting(); _resetLatestStatusForTesting(); Object.assign(gateway, real); _setHydraConfigForTesting(undefined); for (const id of ['ls-own', 'ls-guest', 'ls-shut', 'ls-open', 'ls-owe', 'ls-timer']) { registry.delete(id); threadRegistry.delete(`${id}-thread`) } })

const row = (o: object) => JSON.stringify(o)
const timerRow = (wakeupSource: 'schedule_wakeup' | 'loop_wakeup', text = 'check status') =>
  row({ type: 'user', isMeta: true, promptSource: 'system', turnOrigin: 'scheduled', wakeupSource, scheduledTaskId: 'abc12345', message: { content: text } })
const channelRow = (text: string) =>
  row({ type: 'user', isMeta: true, promptSource: 'system', turnOrigin: 'peer', origin: { kind: 'channel', server: 'plugin:discord:discord' }, message: { content: text } })
const bgTaskRow = () =>
  row({ type: 'user', promptSource: 'system', turnOrigin: 'task_notification', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' } })
const humanRow = (text: string) =>
  row({ type: 'user', promptSource: 'typed', turnOrigin: 'human', origin: { kind: 'human' }, message: { content: text } })
const toolResultRow = (text = 'ok') =>
  row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: text }] } })
const assistantRow = (text: string) =>
  row({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
const toolUseRow = (name: string, input: object) =>
  row({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name, input }] } })
const queuedCommandRow = (attachment: object, isSidechain = false) =>
  row({ type: 'attachment', isSidechain, attachment: { type: 'queued_command', source_uuid: 'u1', delivery_id: 'd1', timestamp: '2026-12-24T12:00:00.000Z', ...attachment } })
const queuedChannelRow = (prompt = '<channel source="plugin:discord:discord" chat_id="1" message_id="9" user="op" user_id="1" ts="t">\nany update?\n</channel>') =>
  queuedCommandRow({ prompt, commandMode: 'prompt', origin: { kind: 'channel', server: 'plugin:discord:discord' }, isMeta: true })
const queuedHumanRow = (prompt = 'typed mid-turn') =>
  queuedCommandRow({ prompt, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true })
const queuedPeerRow = (prompt = '<cross-session-message from="uds:/tmp/s.sock">build green</cross-session-message>') =>
  queuedCommandRow({ prompt, commandMode: 'prompt', origin: { kind: 'peer', from: 'uds:/tmp/s.sock', name: 'worker', body: 'build green' }, isMeta: true })
const queuedTaskNotificationRow = () =>
  queuedCommandRow({ prompt: '<task-notification>\n<task-id>t1</task-id>\n</task-notification>', commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' }, rowSource: 'recorded', runId: 'run-1' })
const queuedHookNoticeRow = () =>
  queuedCommandRow({ prompt: '<task-notification>\nhydra: its classic.Stop hook was skipped.\n</task-notification>', commandMode: 'task-notification', rowSource: 'hook', isMeta: true })

describe('[threads] latest_status', () => {
  // Guards: a spawned session that owes its spawner a report showed nothing in its own thread.
  test('a report owed still shows; a chat reply owed does not', async () => {
    session('ls-owe'); on()
    let sends = 0
    ;(gateway as any).send = async () => ({ id: `r${++sends}` })
    noteReportOwed(registry.get('ls-owe')!)
    postLatestStatus('ls-owe', 'waiting on CI'); await _latestSettled()
    expect(sends).toBe(1)
    notePendingReply('ls-owe', { chat_id: 'ls-owe-thread', message_id: '5', user: 'sam' })
    expect(postLatestStatus('ls-owe', 'answer')).toContain('owed')
  })

  // Guards: terminal text reaching a thread other people read on the session's behalf.
  test('offered only when turned on, and only to a thread\'s own unrestricted session', () => {
    session('ls-own'); session('ls-guest', { sessionType: 'thread_guest' }); session('ls-shut', { policy: { restricted: true } as never }); session('ls-open', {}, 'shared')
    on()
    expect(['ls-own', 'ls-guest', 'ls-shut', 'ls-open'].map(offered)).toEqual([true, false, false, false])
    _setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: undefined })
    expect(offered('ls-own')).toBe(false)
    _setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: true })
    threadRegistry.get('ls-own-thread')!.allowedSenders = ['2']   // someone 👍-admitted into this thread
    expect(offered('ls-own')).toBe(false)
  })

  // Guards: the opt-in ignored, or one channel's opt-in opening every shared channel.
  test('a shared channel that opts in shows it; the others still do not', () => {
    session('ls-open', {}, 'shared'); session('ls-guest', {}, 'other'); on()
    expect(offered('ls-open')).toBe(false)
    const channels = currentHydraConfig().channels!
    _setHydraConfigForTesting({ ...currentHydraConfig(), channels: { ...channels, 'discord:shared': { ...channels['discord:shared']!, latestStatus: true } } })
    expect([offered('ls-open'), offered('ls-guest')]).toEqual([true, false])
  })

  // Guards: a thread filling with status messages, or one that pings.
  test('one silent message per thread, posted at the bottom, the older one deleted, mentions defused', async () => {
    session('ls-own'); on()
    const calls: unknown[] = []
    let n = 0
    ;(gateway as any).send = async (_t: string, text: string, o: any) => { calls.push(['send', text.split('\n')[1], o.silent]); return { id: `m${++n}` } }
    ;(gateway as any).delete = async (_t: string, id: string) => { calls.push(['delete', id]) }
    postLatestStatus('ls-own', 'one @everyone')
    postLatestStatus('ls-own', 'two')
    await _latestSettled()
    expect(calls).toEqual([['send', 'one @\u200beveryone', true], ['send', 'two', true], ['delete', 'm1']])
  })

  // Guards: repeated identical status text churning the thread with delete + repost.
  test('identical text is not posted again; changed text is; a failed send is retried', async () => {
    session('ls-own'); on()
    const calls: unknown[] = []
    let n = 0
    let failNext = true
    ;(gateway as any).send = async (_t: string, text: string) => {
      if (failNext) { failNext = false; throw new Error('network') }
      calls.push(['send', text.split('\n')[1]])
      return { id: `m${++n}` }
    }
    ;(gateway as any).delete = async (_t: string, id: string) => { calls.push(['delete', id]) }
    // Failed first send must not record 'still waiting' as shown.
    postLatestStatus('ls-own', 'still waiting')
    await _latestSettled()
    expect(calls).toEqual([])
    // Retry succeeds; identical text (including whitespace-only diff) is suppressed; changed text posts; returning to old text posts.
    postLatestStatus('ls-own', 'still waiting')
    postLatestStatus('ls-own', 'still waiting')
    postLatestStatus('ls-own', '  still waiting \n')
    postLatestStatus('ls-own', 'ci green')
    postLatestStatus('ls-own', 'ci green')
    postLatestStatus('ls-own', 'still waiting')
    await _latestSettled()
    expect(calls).toEqual([
      ['send', 'still waiting'],
      ['send', 'ci green'], ['delete', 'm1'],
      ['send', 'still waiting'], ['delete', 'm2'],
    ])
  })

  // Guards: timer turns posting "nothing changed" noise while normal turns and mid-turn human messages still show.
  test('timer turns stay quiet; mid-turn person messages and background-task turns still show', async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR
    const dir = mkdtempSync(join(tmpdir(), 'hydra-latest-timer-'))
    process.env.CLAUDE_CONFIG_DIR = dir
    mkdirSync(join(dir, 'projects', '-work'), { recursive: true })
    const transcript = join(dir, 'projects', '-work', 'timer-sess-1.jsonl')
    try {
      session('ls-timer', { claudeSessionId: 'timer-sess-1', adapter: claudeEngine }); on()
      const sent: string[] = []
      let n = 0
      ;(gateway as any).send = async (_t: string, text: string) => { sent.push(text.split('\n')[1]); return { id: `t${++n}` } }
      ;(gateway as any).delete = async () => {}

      // Recurring CronCreate tick: stays quiet.
      writeFileSync(transcript, [
        toolUseRow('CronCreate', { cron: '*/15 * * * *', recurring: true, prompt: 'watch ci' }),
        toolResultRow('created'),
        timerRow('schedule_wakeup', 'watch ci'),
        assistantRow('still pending'),
      ].join('\n'))
      expect(postLatestStatus('ls-timer', 'still pending')).toContain('timer')

      // One-shot CronCreate tick (already gone from session_crons by Stop): stays quiet.
      writeFileSync(transcript, [
        toolUseRow('CronCreate', { cron: '0 9 * * *', recurring: false, prompt: 'check once' }),
        toolResultRow('created'),
        timerRow('schedule_wakeup', 'check once'),
        assistantRow('nothing yet'),
      ].join('\n'))
      expect(postLatestStatus('ls-timer', 'nothing yet')).toContain('timer')

      // ScheduleWakeup / dynamic /loop tick: stays quiet.
      writeFileSync(transcript, [
        toolUseRow('ScheduleWakeup', { delaySeconds: 600, prompt: 'recheck' }),
        toolResultRow('scheduled'),
        timerRow('loop_wakeup', 'recheck'),
        assistantRow('no update'),
      ].join('\n'))
      expect(postLatestStatus('ls-timer', 'no update')).toContain('timer')

      // A person's message arriving mid-turn during a timer turn (queued_command attachment): counts as a normal turn and shows.
      writeFileSync(transcript, [
        timerRow('schedule_wakeup', 'watch ci'),
        toolUseRow('Bash', { command: 'gh pr checks' }),
        toolResultRow('pending'),
        queuedChannelRow(),
        assistantRow('checked: still running'),
      ].join('\n'))
      expect(postLatestStatus('ls-timer', 'checked: still running')).toBe('queued')

      // Background-task turn: stays shown.
      writeFileSync(transcript, [
        bgTaskRow(),
        assistantRow('tests passed'),
      ].join('\n'))
      expect(postLatestStatus('ls-timer', 'tests passed')).toBe('queued')

      // PR watch / other-session channel turn: stays shown.
      writeFileSync(transcript, [
        channelRow('<channel source="plugin:discord:discord" chat_id="1" message_id="" user="worker" user_id="session" ts="t">\ndone\n</channel>'),
        assistantRow('worker finished'),
      ].join('\n'))
      expect(postLatestStatus('ls-timer', 'worker finished')).toBe('queued')

      // Missing transcript ('unknown'): fails open and shows as usual.
      rmSync(transcript)
      expect(postLatestStatus('ls-timer', 'unreadable transcript')).toBe('queued')

      await _latestSettled()
      expect(sent).toEqual(['checked: still running', 'tests passed', 'worker finished', 'unreadable transcript'])
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('scanTimerTurn / readLastTurnWasTimer', () => {
  test('skips tool_result, turnCompanion (skill bodies), compaction summaries and sidechain rows', () => {
    const skillBody = row({ type: 'user', isMeta: true, turnCompanion: true, sourceToolUseID: 'tu1', message: { content: 'Base directory for this skill: ...' } })
    const compact = row({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, turnOrigin: 'scheduled', message: { content: 'This session is being continued...' } })
    const sidechain = row({ type: 'user', isSidechain: true, message: { content: 'subagent prompt' } })
    expect(scanTimerTurn([timerRow('schedule_wakeup'), toolResultRow(), skillBody, compact, sidechain, assistantRow('quiet')])).toBe(true)
    expect(scanTimerTurn([timerRow('loop_wakeup'), humanRow('typed next turn'), assistantRow('answer')])).toBe(false)
    expect(scanTimerTurn([toolResultRow(), assistantRow('only tools in slice')])).toBe('unknown')
  })

  test('mid-turn queued_command attachments count as non-timer prompts, except Claude Code hook notices', () => {
    expect(scanTimerTurn([timerRow('schedule_wakeup'), queuedChannelRow(), assistantRow('answer')])).toBe(false)
    expect(scanTimerTurn([timerRow('loop_wakeup'), queuedHumanRow(), assistantRow('answer')])).toBe(false)
    expect(scanTimerTurn([timerRow('schedule_wakeup'), queuedPeerRow(), assistantRow('answer')])).toBe(false)
    expect(scanTimerTurn([timerRow('schedule_wakeup'), queuedTaskNotificationRow(), assistantRow('answer')])).toBe(false)
    // Claude Code's own hook notice (commandMode: task-notification, isMeta: true, no origin) keeps the turn a timer turn.
    expect(scanTimerTurn([timerRow('schedule_wakeup'), queuedHookNoticeRow(), assistantRow('nothing changed')])).toBe(true)
    // Sidechain queued_command attachments belong to a subagent, not the main turn.
    expect(scanTimerTurn([timerRow('schedule_wakeup'), queuedCommandRow({ prompt: 'sub', commandMode: 'prompt', origin: { kind: 'human' } }, true), assistantRow('nothing changed')])).toBe(true)
  })

  test('doubles tail read across long tool output and returns unknown when unreadable or missing', () => {
    const bigTool = toolResultRow('x'.repeat(200))
    const file = [timerRow('schedule_wakeup'), ...Array.from({ length: 600 }, () => bigTool), assistantRow('done')].join('\n')
    const reads: number[] = []
    expect(readLastTurnWasTimer('t.jsonl', (_p, bytes) => { reads.push(bytes); return file.slice(Math.max(0, file.length - bytes)) })).toBe(true)
    expect(reads.length).toBeGreaterThan(1)
    expect(readLastTurnWasTimer('missing.jsonl', () => null)).toBe('unknown')
    expect(readLastTurnWasTimer('empty.jsonl', () => '')).toBe('unknown')
  })
})
