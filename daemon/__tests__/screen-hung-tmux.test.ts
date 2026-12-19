// A pane's text is read through the host (LocalHost.screen). On this machine it must read as the raw tmux calls did:
// a tmux that does not answer fails the read (peek reports it; the probe and the reply guard see no pane), it is
// then not asked again until the hold ends, and the pane asked for is exactly the one named, window and colors included.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { execFileSync } from 'child_process'
import { gateway } from '../../infra/config.js'
import { _setTmuxForTesting, TMUX_HOLD_MS } from '../../infra/tmux.js'
import { hosts } from '../../infra/host/pool.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { handlePeekIntercept } from '../../app/commands/thread.js'
import { _resetReplyGuardForTesting, _resetDeps, _ESCALATION_GRACE_MS, handleSilenceEvent, noteActivityForSession, notePendingReply } from '../../app/reply-guard.js'
import { _resetIO, paneProbeSeams } from '../../app/pane-probe.js'
import { fakeAdapter } from './test-harness.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

let tmux: FakeTmux
let sent: string[]
let freeze: boolean
const saved = { send: gateway.send, react: gateway.react }
const whichSpy = spyOn(Bun, 'which')
beforeEach(() => {
  tmux = withFakeTmux(); sent = []; freeze = false
  whichSpy.mockImplementation(((name: string) => (name === 'freeze' && freeze ? '/usr/bin/true' : null)) as any)
  ;(gateway as any).send = async (_c: string, t: string) => { sent.push(t); return { id: 'x' } }
  ;(gateway as any).react = async () => {}
  _resetIO(); _resetDeps(); _resetReplyGuardForTesting()
})
afterEach(() => {
  registry.delete('scr-1'); registry.deleteThread('scr-thread'); tmux.restore(); Object.assign(gateway, saved)
  _resetReplyGuardForTesting(); whichSpy.mockReset()
})

function threadSession(surface: string): void {
  registry.set('scr-1', {
    sessionId: 'scr-1', tmuxName: 'scr', topic: 't', threadId: 'scr-thread', createdAt: Date.now(), lastActive: Date.now(),
    listening: false, engine: 'claude', sessionType: 'thread_owner', messageCount: 0,
    sessionMetadata: { role: 'worker', tools: [], model: 'm', cwd: '', platform: 'discord' },
    adapter: fakeAdapter({ usage: () => null, surface: () => surface }),
  } as any)
  registry.setThread('scr-thread', 'scr-1')
}
const peek = () => handlePeekIntercept({ id: 'm1', channelId: 'scr-thread', isThread: true, content: 'x' } as any)
const settle = () => new Promise<void>(r => setTimeout(r, 0))
// main has no registry record; it owes the operator a reply, and the second silence event is the one that escalates.
async function mainSilent(): Promise<void> {
  const T0 = 1_000_000_000
  spyOn(transport, 'has').mockReturnValue(true)
  notePendingReply('main', { chat_id: 'chat-1', message_id: 'msg-1', user: 'kevin', user_id: 'U1', ts: '2026-07-09T00:00:00.000Z' }, T0)
  noteActivityForSession('main', T0 + 1000)
  handleSilenceEvent('main', T0 + 60_000)
  handleSilenceEvent('main', T0 + 60_000 + _ESCALATION_GRACE_MS)
  await settle()
}

test('peek with a hung tmux reports the failed capture, not an empty pane', async () => {
  threadSession('scr'); tmux.hang()
  await peek()
  expect(sent.some(t => t.includes('capture failed'))).toBe(true)
})

test("peek reads the surface's own window, so a Codex session shows its chat pane", async () => {
  threadSession('scr:hydra-chat'); tmux.alive('scr'); tmux.pane('scr:hydra-chat', 'codex chat\n')
  await peek()
  expect(tmux.calls().some(c => c.startsWith('capture-pane -t scr:hydra-chat '))).toBe(true)
  expect(tmux.calls().some(c => c.startsWith('capture-pane -t scr '))).toBe(false)
})

test('the pane probe reads a hung tmux as null and a live pane as trimmed, joined-wrapped scrollback', async () => {
  tmux.pane('scr', 'login\n\n')
  expect(await paneProbeSeams.capturePaneTail('scr', 30)).toBe('login')
  expect(tmux.calls().some(c => /^capture-pane -t scr .*-J .*-S -30$/.test(c))).toBe(true)
  tmux.hang()
  expect(await paneProbeSeams.capturePaneTail('scr', 30)).toBeNull()
})

test('the reply guard relays a live pane as text, and a hung tmux sends nothing and throws nothing', async () => {
  tmux.pane('main', 'stuck on a prompt\n')
  await mainSilent()
  expect(sent.some(t => t.includes('stuck on a prompt'))).toBe(true)
  expect(tmux.calls().some(c => /^capture-pane -t main -p -S -50$/.test(c))).toBe(true)

  sent.length = 0; _resetReplyGuardForTesting(); tmux.hang()
  await mainSilent()
  expect(sent).toEqual([])
})

test('a screenshot is made from the pane with its colors: -e reaches the capture on both screenshot paths', async () => {
  freeze = true; tmux.alive('scr'); tmux.pane('scr', 'x\n')
  threadSession('scr')
  await peek()
  expect(tmux.calls().some(c => /^capture-pane -t scr -e /.test(c))).toBe(true)

  tmux.pane('main', 'y\n')
  await mainSilent()
  expect(tmux.calls().some(c => /^capture-pane -t main -e /.test(c))).toBe(true)
})

test('a tmux that timed out is not asked again during the hold, and is asked once it ends', async () => {
  let asked = 0, clock = 1_000
  _setTmuxForTesting({ exec: (() => { asked++; throw Object.assign(new Error('tmux timed out'), { code: 'ETIMEDOUT' }) }) as unknown as typeof execFileSync, now: () => clock })
  const read = () => hosts.of({ tmuxName: 'scr' }).screen({ tmuxName: 'scr' }).catch(e => e)
  expect((await read()).code).toBe('ETIMEDOUT')
  expect((await read()).code).toBe('ETIMEDOUT')
  expect(asked).toBe(1)
  clock += TMUX_HOLD_MS + 1
  await read()
  expect(asked).toBe(2)
})
