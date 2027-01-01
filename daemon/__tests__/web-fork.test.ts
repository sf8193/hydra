import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'events'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { forkDeps, forkFrom } from '../../app/web-fork.js'
import { chatFrom } from '../../engines/claude-chat.js'
import { claudeForkProcess, cutConversation } from '../../infra/claude-fork.js'
import { projectsRoot } from '../../infra/usage.js'
import { threadRegistry } from '../../sessions/registry.js'

const AT = '2026-01-02T03:04:05.000Z'
const call = { type: 'assistant', timestamp: AT, message: { content: [{ type: 'tool_use', id: 't', name: 'mcp__plugin_discord_discord__reply', input: { chat_id: '9', text: 'hi' } }] } }
const answered = { type: 'user', timestamp: AT, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'sent (id: 5)' }] } }
const end = (uuid: string, type: string) => ({ type: 'assistant', uuid, timestamp: AT, message: { stop_reason: 'end_turn', content: [{ type, [type]: '.' }] } })

describe('fork from an earlier turn', () => {
  // Guards: a resumed, ended read_only session forking with Edit back, under an older record, into the default channel.
  test('forks the newest record of the log, with its tool block, in its channel', async () => {
    const entry = (sessionId: string, extra: object) => ({ sessionId, tmuxName: 'sage', ...extra })
    threadRegistry.threads.set('web-1', { threadId: 'web-1', topic: 't', anchorChannelId: 'dm', sessionHistory: [entry('old', {}), entry('new', { disallowedTools: ['Edit'] })] } as any)
    const spawned: unknown[][] = []
    const message = { id: '5', at: AT, cut: 'u', from: { who: 'session' }, text: '', files: [] }
    try {
      await forkFrom('web-1', '5', 'sam', {
        ...forkDeps, records: () => [{ sessionId: 'old', claudeSessionId: 'c' }, { sessionId: 'new', claudeSessionId: 'c' }] as any,
        engine: () => ({ chat: () => ({ messages: [message] }) }) as any,
        inspect: async () => ({ ok: true as const, cwd: '/w', trusted: true, claudeConfigDir: '/c' }),
        cut: async () => ({ ok: true as const, id: 'cut', at: AT }),
        discardCut: async () => ({ ok: true as const }),
        spawn: async (...args) => { spawned.push(args); return { threadId: 'web-2' } as any },
      })
      expect([spawned[0]![1], (spawned[0]![3] as any).disallowedTools]).toEqual(['dm', ['Edit']])
    } finally { threadRegistry.threads.delete('web-1') }
  })

  // Guards: replies of a turn that hit an API error being cut after the next turn's end, which keeps what the fork must not know.
  test('a turn that failed gives its reply no cut', () => {
    const next = { type: 'user', origin: { kind: 'human' }, timestamp: AT, message: { content: 'again' } }
    const failed = { type: 'assistant', isApiErrorMessage: true, timestamp: AT, message: { content: [] } }
    for (const between of [[failed, next], [next]]) {
      expect(chatFrom([call, answered, ...between, end('words', 'text')].map(l => JSON.stringify(l)), '9').messages[0]!.cut).toBeUndefined()
    }
  })

  // Guards: a cut inside a turn, which drops a tool call or leaves a message the new session would act on again.
  test('a reply is cut after the last line its turn ended on, and not while the turn runs', () => {
    const read = (...lines: object[]) => chatFrom(lines.map(l => JSON.stringify(l)), '9').messages.map(m => m.cut)
    expect(read(call, answered)).toEqual([undefined])
    expect(read(call, answered, end('thinking', 'thinking'), end('words', 'text'))).toEqual(['words'])
  })

  // Guards: a Claude update that ignores the flag, which would hand the new session everything it was to forget.
  test('a cut that kept the next turn is refused and removed', async () => {
    const dir = join(projectsRoot(), '-work')
    mkdirSync(dir, { recursive: true })
    const lines = (...uuids: string[]) => uuids.map(uuid => JSON.stringify({ type: 'user', uuid, timestamp: AT })).join('\n')
    writeFileSync(join(dir, 'source.jsonl'), lines('one', 'two'))
    const orig = claudeForkProcess.spawn
    let kept = ['one'], made = ''
    claudeForkProcess.spawn = ((args: string[]) => {
      made = join(dir, `${args[args.indexOf('--session-id') + 1]}.jsonl`)
      writeFileSync(made, lines(...kept))
      const child: any = new EventEmitter()
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
      child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
      setTimeout(() => { child.stdout.emit('data', '{}'); child.emit('close', 0, null) }, 0)
      return child
    }) as any
    try {
      expect(await cutConversation('source', 'one', dir)).toMatchObject({ at: AT })
      kept = ['one', 'two']
      expect(await cutConversation('source', 'one', dir)).toEqual({ error: 'Claude did not cut the history there' })
      expect(existsSync(made)).toBe(false)
    } finally { claudeForkProcess.spawn = orig }
  })
})
