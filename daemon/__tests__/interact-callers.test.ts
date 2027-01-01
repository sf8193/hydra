// What each caller asks of the host, seen as the tmux calls that result (the host's own behaviour is in interact.test.ts).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { BridgeTransport } from '../../sessions/bridge-transport.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { pasteTypedInput, _resetIO } from '../../app/pane-probe.js'
import { fakeAdapter } from './test-harness.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

let tmux: FakeTmux
beforeEach(() => { tmux = withFakeTmux(); _resetIO() })
afterEach(() => tmux.restore())
const engine = () => new ClaudeEngine(new BridgeTransport())
const sent = () => tmux.calls().filter(c => /^(send-keys|load-buffer|paste-buffer)/.test(c)).map(c => c.replace(/ -b \S+/, ' -b B').replace(/ \/\S+\/text$/, ''))

test('Claude: raw keys are sent as separate keys, text is typed literally then its trailing key (Enter by default), an interrupt is one Escape', async () => {
  const info = { tmuxName: 'c1' } as any
  await engine().sendKeys(info, 'Down  Enter', { raw: true })
  await engine().sendKeys(info, '/status')
  await engine().sendKeys(info, '/model', { trailingKey: 'Tab' })
  await engine().interrupt(info)
  expect(sent()).toEqual([
    'send-keys -t =c1: Down Enter',
    'send-keys -t =c1: -l /status', 'send-keys -t =c1: Enter',
    'send-keys -t =c1: -l /model', 'send-keys -t =c1: Tab',
    'send-keys -t =c1: Escape',
  ])
})

test('a typed-input paste into the pane is followed by its Enter, after the paste', async () => {
  tmux.pane('p1', '❯ \nctx: 1%')
  const info = { tmuxName: 'p1', adapter: fakeAdapter({ detectBlockingState: () => null }) } as any
  expect(await pasteTypedInput(info, 'hello')).toBe(true)
  expect(sent()).toEqual(['load-buffer -b B', 'paste-buffer -p -d -b B -t =p1:', 'send-keys -t =p1: Enter'])
})
