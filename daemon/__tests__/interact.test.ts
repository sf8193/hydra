// Writes into a pane go through LocalHost.interact, on the real execFile path (a tmux shim on PATH; a seam-only fake would not
// reach the kill or the argument vector). Pinned Codex submission is spec'd in codex-key-submit and codex-key-replacement.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { INTERACT_TIMEOUT_MS, LocalHost, localTimeouts } from '../../infra/host/local-host.js'

let dir: string
const savedPath = process.env.PATH
const host = new LocalHost()
const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[])
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hydra-interact-'))
  writeFileSync(join(dir, 'calls'), '')
  // One JSON array per call; display-message answers as a live pane. `hang` never answers.
  writeFileSync(join(dir, 'tmux'), `#!/usr/bin/perl
my $q = sub { my $s = shift; $s =~ s/(["\\\\])/\\\\$1/g; $s =~ s/\\n/\\\\n/g; "\\"$s\\"" };
open(my $l, '>>', '${dir}/calls') or die;
print $l '[' . join(',', map { $q->($_) } @ARGV) . "]\\n";
close $l;
# a tmux with buffers: load-buffer fills a named buffer, paste-buffer appends it to the pane's log. Slow, so concurrent pastes overlap.
if ($ARGV[0] eq 'load-buffer') { select(undef, undef, undef, 0.15); system('cp', $ARGV[3], '${dir}/buf-' . $ARGV[2]); }
if ($ARGV[0] eq 'paste-buffer') { select(undef, undef, undef, 0.15); system("cat '${dir}/buf-$ARGV[4]' >> '${dir}/pane-$ARGV[6]'"); }
select(undef, undef, undef, 0.3) if grep { $_ eq 'SLOW' } @ARGV;
print "%1 100 0\\n" if $ARGV[0] eq 'display-message';
exec 'sleep', '5' if grep { $_ eq '=hang:' } @ARGV;
`)
  chmodSync(join(dir, 'tmux'), 0o755)
  process.env.PATH = `${dir}:${savedPath}`
})
afterEach(() => { process.env.PATH = savedPath; rmSync(dir, { recursive: true, force: true }) })

const paneLog = (pane: string) => readFileSync(join(dir, `pane-${pane}`), 'utf8')

test('a paste of any length reaches the named pane through a buffer and a file that are gone afterwards', async () => {
  await host.interact({ tmuxName: 's', window: 'w' }, { kind: 'paste', text: 'x'.repeat(40_000) })
  const [load, paste] = calls()
  expect(load!.slice(0, 2)).toEqual(['load-buffer', '-b'])
  expect(paste!.slice(0, 4)).toEqual(['paste-buffer', '-p', '-d', '-b'])
  expect(paste!.slice(5)).toEqual(['-t', '=s:w'])
  expect(paneLog('=s:w')).toBe('x'.repeat(40_000))
  expect(existsSync(load![3]!)).toBe(false)
})

test('a paste strips ESC so embedded paste-end sequences cannot break out of bracketed paste', async () => {
  await host.interact({ tmuxName: 'esc' }, { kind: 'paste', text: 'hi\x1b[201~\r/quit\x1b[200~\r' })
  expect(paneLog('=esc:')).toBe('hi[201~\r/quit[200~\r')
})

test('a paste that fails deletes its buffer', async () => {
  writeFileSync(join(dir, 'tmux'), readFileSync(join(dir, 'tmux'), 'utf8').replace("if ($ARGV[0] eq 'paste-buffer') {", "exit 1 if $ARGV[0] eq 'paste-buffer';\nif ($ARGV[0] eq 'paste-buffer') {"))
  await expect(host.interact({ tmuxName: 's' }, { kind: 'paste', text: 'x' })).rejects.toThrow()
  const [load] = calls()
  expect(calls().some(c => c[0] === 'delete-buffer' && c[2] === load![2])).toBe(true)
})

test('two concurrent pastes to two panes each reach their own pane', async () => {
  await Promise.all([
    host.interact({ tmuxName: 'one' }, { kind: 'paste', text: 'ONE' }),
    host.interact({ tmuxName: 'two' }, { kind: 'paste', text: 'TWO' }),
  ])
  expect([paneLog('=one:'), paneLog('=two:')]).toEqual(['ONE', 'TWO'])
})

test('two typed messages to one pane never interleave, and an interrupt does not wait behind them', async () => {
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  const first = host.interact({ tmuxName: 'p' }, { kind: 'literal', text: 'A', pinned: { ready: () => held } })
  await host.interact({ tmuxName: 'p' }, { kind: 'interrupt' })
  expect(calls().filter(c => c[0] === 'send-keys')).toEqual([['send-keys', '-t', '=p:', 'Escape']])
  release()
  const second = host.interact({ tmuxName: 'p' }, { kind: 'literal', text: 'B', trailingKey: 'Tab' })
  await Promise.all([first, second])
  // The pinned text and its Enter go to the pane id the pin found, never the window name; unpinned sends go to the name.
  expect(calls().filter(c => c[0] === 'send-keys').map(c => c.slice(2))).toEqual([['=p:', 'Escape'], ['%1', '-l', 'A'], ['%1', 'Enter'], ['=p:', '-l', 'B'], ['=p:', 'Tab']])
})

test('an interrupt does not land between a typed message and its Enter', async () => {
  const sending = host.interact({ tmuxName: 'p' }, { kind: 'literal', text: 'SLOW' })
  await Bun.sleep(100)
  await host.interact({ tmuxName: 'p' }, { kind: 'interrupt' })
  await sending
  expect(calls().filter(c => c[0] === 'send-keys').map(c => c.slice(2))).toEqual([['=p:', '-l', 'SLOW'], ['=p:', 'Enter'], ['=p:', 'Escape']])
})

test('a tmux that does not answer is a failed send within the bound, not a hang', async () => {
  localTimeouts.interactMs = 150
  try {
    const start = Date.now()
    await expect(host.interact({ tmuxName: 'hang' }, { kind: 'keys', keys: ['Enter'] })).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(1500)
  } finally { localTimeouts.interactMs = INTERACT_TIMEOUT_MS }
})
