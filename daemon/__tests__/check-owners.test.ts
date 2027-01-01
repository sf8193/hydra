import { describe, test, expect } from 'bun:test'
import { RULES, violations } from '../../scripts/check-owners.js'

const file = (path: string, ...lines: string[]) => ({ path, text: lines.join('\n') })
const hits = (path: string, ...lines: string[]) => violations([file(path, ...lines)])

describe('check-owners: kill-server needs -S (no exemption, tests included)', () => {
  // This rule's hits only: these fixtures' raw sync execs are the raw-sync rule's to catch.
  const hits = (path: string, ...lines: string[]) => violations([file(path, ...lines)]).filter(v => v.includes('kill-server without -S'))
  test("the line that killed every live session (Sep 28), in the real file it was in", () => {
    const v = hits('test-setup.ts', "  try { execFileSync('tmux', ['kill-server'], { env: { ...process.env, TMUX_TMPDIR: join(stateDir, 'tmux'), TMUX: '' } }) } catch {}")
    expect(v).toHaveLength(1)
    expect(v[0]).toContain('kill-server without -S')
  })

  test('caught in tests too, in shell scripts, in shell strings and double quotes', () => {
    expect(hits('daemon/__tests__/a.test.ts', "execFileSync('tmux', ['kill-server'])")).toHaveLength(1)
    expect(hits('stop-byte.sh', 'tmux kill-server')).toHaveLength(1)
    expect(hits('daemon/x.ts', 'execSync(`tmux kill-server`)')).toHaveLength(1)
    expect(hits('daemon/x.ts', 'execFileSync("tmux", ["kill-server"])')).toHaveLength(1)
  })

  test('a -S in an earlier tmux call does not count (hydra has no semicolons)', () => {
    expect(hits('daemon/x.ts', "x('-S'); execFileSync('tmux', ['kill-server'])")).toHaveLength(1)
    expect(hits('daemon/x.ts', "const has = execFileSync('tmux', ['-S', sock, 'ls'])", "execFileSync('tmux', ['kill-server'], { env })")).toHaveLength(1)
    expect(hits('daemon/x.ts', "tmux(['-S', sock, 'list-sessions'])", "tmux(['kill-server'])")).toHaveLength(1)
  })

  test('a socket path containing "tmux-" does not end the call; a tmuxBin variable counts as tmux', () => {
    expect(hits('daemon/x.ts', "execFileSync('tmux', ['-S', join(dir, `tmux-${uid}`, 'default'), 'kill-server'])")).toEqual([])
    expect(hits('scripts/x.ts', "execFileSync(tmuxBin, ['-S', socket, 'kill-server'])")).toEqual([])
    expect(hits('daemon/x.ts', "const args = ['kill-server']")).toHaveLength(1)
  })

  test('by exact socket is fine — same line, wrapped, double-quoted, or in a shell string', () => {
    expect(hits('daemon/x.ts', "execFileSync('tmux', ['-S', socket, 'kill-server'])")).toEqual([])
    expect(hits('daemon/x.ts', "execFileSync('tmux', ['-S', socket,", "  'kill-server'])")).toEqual([])
    expect(hits('daemon/x.ts', 'execFileSync("tmux", ["-S", socket, "kill-server"])')).toEqual([])
    expect(hits('x.sh', 'tmux -S "$sock" kill-server')).toEqual([])
  })

  test('comments are ignored', () => {
    expect(hits('daemon/x.ts', '// never run tmux kill-server without a socket')).toEqual([])
  })
})

describe('check-owners: deleting work only in worktree-manager', () => {
  const spellings = [
    "await execAsync('git', ['-C', repo, 'branch', '-D', b])",
    "await execAsync('git', ['-C', repo, 'branch', '-d', b])",
    'await execAsync("git", ["-C", repo, "branch", "--delete", b])',
    'execSync(`git branch -D ${b}`)',
    "execAsync('git', ['-C', repo, 'worktree', 'remove', p])",
    "execAsync('git', ['-C', repo, 'worktree', 'prune'])",
  ]
  for (const line of spellings) {
    test(`caught outside the owner: ${line}`, () => { expect(hits('daemon/factory.ts', line)).toHaveLength(1) })
  }
  test('split across lines is caught', () => {
    expect(hits('daemon/factory.ts', "execAsync('git', ['-C', repo,", "  'branch', '-D', b])")).toHaveLength(1)
  })
  test('an unrelated -d near the word branch is not a git delete', () => {
    expect(hits('daemon/x.ts', 'const branch = pick()', "execFileSync('curl', ['-d', body])")).toEqual([])
  })

  test('in shell scripts too; allowed in worktree-manager', () => {
    expect(hits('cleanup.sh', 'git worktree remove "$wt"')).toHaveLength(1)
    expect(hits('infra/worktree-manager.ts', ...spellings)).toEqual([])
  })
})

describe('check-owners: raw tmux liveness and exec only in owners', () => {
  test('a new raw tmux liveness gate is caught (with or without a space); owners, imports and the definition pass', () => {
    expect(hits('connectors/github/pr-watch.ts', "if (tmuxSessionState(n) === 'dead') continue")).toHaveLength(1)
    expect(hits('connectors/github/pr-watch.ts', 'if (owner && tmuxLiveness(owner.tmuxName)) continue')).toHaveLength(1)
    expect(hits('connectors/github/pr-watch.ts', 'if (tmuxLiveness (n)) continue')).toHaveLength(1)
    expect(hits('connectors/github/pr-watch.ts', "import { tmuxLiveness as t } from './tmux.js'")).toEqual([])
    expect(hits('infra/tmux.ts', 'return tmuxLiveness(info.tmuxName)')).toEqual([])
    expect(hits('daemon/x.ts', 'export function tmuxLiveness(name: string): string {')).toEqual([])
  })

  test('a session is created or killed only through the host: a stray tmuxNewSession, tmuxCreateSession or kill-session is caught', () => {
    const made = (path: string, line: string) => hits(path, line).filter(v => v.includes('raw tmux session create or kill'))
    expect(made('app/zz.ts', "tmuxNewSession(['-d', '-s', name, cmd])")).toHaveLength(1)
    expect(made('app/zz.ts', 'await tmuxCreateSession(name, [cmd])')).toHaveLength(1)
    expect(made('app/zz.ts', "tmuxSync(['new-session', '-d', '-s', n, cmd])")).toHaveLength(1)
    expect(made('infra/tmux-session.ts', "tmuxNewSession(['-d'])")).toEqual([])
    expect(made('infra/host/local-host.ts', 'tmuxCreateSession(name, [cmd])')).toEqual([])
    expect(made('app/zz.ts', "import { killSessionTool } from './kill-session-tool.js'")).toEqual([])
  })

  test('a worktree operation runs only through the host: a stray call or an aliased import is caught; the manager and the host pass', () => {
    const asked = (path: string, line: string) => hits(path, line).filter(v => v.includes('worktree-manager functions'))
    expect(asked('app/zz.ts', 'await processCwds()')).toHaveLength(1)
    expect(asked('app/zz.ts', 'await createWorktree(cfg)')).toHaveLength(1)
    expect(asked('app/zz.ts', 'await destroyWorktree(r, p, b)')).toHaveLength(1)
    expect(asked('app/zz.ts', 'await removeAdoptedWorktree(w, [])')).toHaveLength(1)
    expect(asked('app/zz.ts', 'await cleanScratchWorktrees([])')).toHaveLength(1)
    expect(asked('app/zz.ts', "import { reattachWorktree as r } from '../infra/worktree-manager.js'")).toHaveLength(1)
    expect(asked('infra/host/local-host.ts', 'reattachWorktree(a, b, c)')).toEqual([])
    expect(asked('infra/host/local-host.ts', 'createWorktree(cfg)')).toEqual([])
    expect(asked('infra/worktree-manager.ts', 'processCwds()')).toEqual([])
  })

  test('confinement file helpers run only in the host: a stray call or an aliased import is caught; the host and the helper\'s own file pass', () => {
    const asked = (path: string, line: string) => hits(path, line).filter(v => v.includes('inbox/spill/confinement file helpers outside the host'))
    expect(asked('app/zz.ts', 'await snapshotConfinedFiles(dir)')).toHaveLength(1)
    expect(asked('app/zz.ts', "import { snapshotConfinedFiles as s } from '../engines/write-confinement.js'")).toHaveLength(1)
    expect(asked('infra/host/local-host.ts', 'snapshotConfinedFiles(dir)')).toEqual([])
    expect(asked('engines/write-confinement.ts', 'export function snapshotConfinedFiles(dir) {}')).toEqual([])
  })

  test('a host task is run only through the host: a stray call or an aliased import is caught; the task files and the host pass', () => {
    const ran = (path: string, line: string) => hits(path, line).filter(v => v.includes('host tasks'))
    expect(ran('app/zz.ts', 'await runPreHandoffHook(info, path)')).toHaveLength(1)
    expect(ran('app/zz.ts', 'preHandoffTask(info, p)')).toHaveLength(1)
    expect(ran('app/zz.ts', "import { detectPrUrl as d } from '../infra/detect-pr.js'")).toHaveLength(1)
    expect(ran('engines/zz.ts', 'return runFork(argv, cwd, 5000)')).toHaveLength(1)
    expect(ran('infra/host/local-host.ts', 'detectPrUrl(task.cwd)')).toEqual([])
    expect(ran('infra/hooks.ts', 'runPreHandoffHook(info, path)')).toEqual([])
  })

  test('has-session is asked only in infra/tmux.ts: any form, anywhere else, is caught', () => {
    const asked = (path: string, line: string) => hits(path, line).filter(v => v.includes('tmux has-session outside infra/tmux.ts'))
    expect(asked('app/router.ts', "execFileSync('tmux', ['has-session', '-t', n])")).toHaveLength(1)
    expect(asked('app/router.ts', 'execSync(`tmux has-session -t ${n}`)')).toHaveLength(1)
    expect(asked('engines/claude-engine.ts', "tmuxSync(['has-session', '-t', n], { ignoreHold: true })")).toHaveLength(1)
    expect(asked('infra/tmux.ts', "tmuxSync(['has-session', '-t', name], opts)")).toEqual([])
    expect(asked('infra/util.ts', "tmuxSync(['has-session', '-t', name], opts)")).toHaveLength(1)
    expect(asked('cli/helpers.ts', "execFileSync('tmux', ['has-session', '-t', name])")).toEqual([])
  })

  test('a raw kill-session/window/pane exec is caught, in any quoting; infra/tmux.ts and tmuxSync pass', () => {
    const kills = (path: string, line: string) => hits(path, line).filter(v => v.includes('raw tmux kill-session'))
    expect(kills('app/router.ts', 'execFileSync("tmux", ["kill-window", "-t", n])')).toHaveLength(1)
    expect(kills('sessions/registry.ts', "execFileSync('tmux', ['kill-session', '-t', n])")).toHaveLength(1)
    expect(kills('sessions/registry.ts', "tmuxSync(['kill-session', '-t', n])")).toEqual([])
    expect(kills('infra/tmux.ts', "execFileSync('tmux', ['kill-session', '-t', n])")).toEqual([])
  })

  test('a raw sync tmux exec is caught in the daemon, wrapped or in a shell string; infra/tmux.ts, the CLI and tmuxSync pass', () => {
    const raw = (path: string, ...lines: string[]) => hits(path, ...lines).filter(v => v.includes('raw sync tmux exec'))
    expect(raw('daemon/foo.ts', "execFileSync('tmux', ['list-panes'], { timeout: 2000 })")).toHaveLength(1)
    expect(raw('app/reply-guard.ts', 'return execSync(', '  `tmux capture-pane -t ${t} -p`,', ')')).toHaveLength(1)
    expect(raw('app/cli-handler.ts', "Bun.spawnSync(['tmux', 'list-sessions'])")).toHaveLength(1)
    expect(raw('daemon/foo.ts', "tmuxSync(['list-panes'])")).toEqual([])
    expect(raw('infra/tmux.ts', "execFileSync('tmux', args)")).toEqual([])
    expect(raw('cli/lifecycle.ts', "execFileSync('tmux', ['capture-pane'])")).toEqual([])
  })

  test('tests are exempt from the liveness/exec rules (both test-file shapes)', () => {
    expect(hits('daemon/__tests__/a.test.ts', "execFileSync('tmux', ['has-session', '-t', n])")).toEqual([])
    expect(hits('daemon/__tests__/fake-tmux.ts', 'tmuxLiveness(n)')).toEqual([])
    expect(hits('cli/x.test.ts', 'tmuxLiveness(n)')).toEqual([])
  })
})

describe('check-owners: raw ssh spawn is disallowed', () => {
  const raw = (path: string, ...lines: string[]) => hits(path, ...lines).filter(v => v.includes('raw ssh spawn'))
  test('every ssh spawn form is caught, including former SshHost path', () => {
    expect(raw('app/foo.ts', "spawn('ssh', ['-o', 'BatchMode=yes', host])")).toHaveLength(1)
    expect(raw('app/foo.ts', "Bun.spawn(['ssh', host, 'ls'])")).toHaveLength(1)
    expect(raw('app/foo.ts', 'execSync(`ssh ${host} ls`)')).toHaveLength(1)
    expect(raw('app/foo.ts', "spawn('/usr/bin/ssh', [host])")).toHaveLength(1)
    expect(raw('app/foo.ts', "await execa('ssh', [host])")).toHaveLength(1)
    expect(raw('app/foo.ts', 'await $`ssh ${host} ls`')).toHaveLength(1)
    expect(raw('app/foo.ts', "spawn('sshd-check', [])", "const sshHost = 1")).toEqual([])
    expect(raw('infra/host/ssh-host.ts', "spawn('ssh', [target])")).toHaveLength(1)
  })
})

describe('check-owners: raw gateway.send() outside safeSend', () => {
  const raw = (path: string, ...lines: string[]) => hits(path, ...lines).filter(v => v.includes('raw gateway.send() outside safeSend'))

  test('caught in non-owner daemon files (plain, optional-chained, cast, or wrapped)', () => {
    expect(raw('app/router.ts', "void gateway.send(msg.channelId, 'hi')")).toHaveLength(1)
    expect(raw('app/router.ts', "await gateway?.send(ch, 'hi')")).toHaveLength(1)
    expect(raw('app/router.ts', "await (gateway as any).send(ch, 'hi')")).toHaveLength(1)
    expect(raw('app/commands/thread.ts', 'await gateway', "  .send(ch, 'hi')")).toHaveLength(1)
  })

  test('capped files pass at their exact cap, fail above (with line numbers), and fail below (self-tightening)', () => {
    expect(raw('app/bridge-dispatch.ts', 'gateway.send(a, b)', 'gateway.send(a, b)')).toEqual([])
    const over = raw('app/bridge-dispatch.ts', 'gateway.send(a, b)', 'gateway.send(a, b)', 'gateway.send(a, b)')
    expect(over).toHaveLength(1)
    expect(over[0]).toContain('lines 1, 2, 3')
    const under = raw('app/bridge-dispatch.ts', 'gateway.send(a, b)')
    expect(under).toHaveLength(1)
    expect(under[0]).toContain('lower the cap')
  })

  test('block and JSDoc comments are ignored without shifting line numbers or eating code after // /*', () => {
    expect(raw('app/router.ts', '/** posts via gateway.send(ch, text) */', '/* gateway.send(a, b) */')).toEqual([])
    expect(raw('app/lifecycle/spawn-stages.ts', '/**', ' * note: gateway.send(a, b)', ' */', 'gateway.send(a, b)')).toEqual([])
    const afterBlock = raw('app/router.ts', '/**', ' * line 2', ' */', 'gateway.send(a, b)')
    expect(afterBlock).toHaveLength(1)
    expect(afterBlock[0]).toContain('app/router.ts:4:')
    const afterLineCommentOpen = raw('app/router.ts', '// see /* x', 'gateway.send(a, b)', '/* y */')
    expect(afterLineCommentOpen).toHaveLength(1)
    expect(afterLineCommentOpen[0]).toContain('app/router.ts:2:')
  })

  test('allowed in safeSend and tests; gateway.sendDM and line comments pass', () => {
    expect(raw('infra/util.ts', "await gateway.send(channelId, chunks[i], opts)")).toEqual([])
    expect(raw('daemon/__tests__/a.test.ts', "spyOn(gateway, 'send'); await gateway.send('t1', 'hi')")).toEqual([])
    expect(raw('app/router.ts', "await gateway.sendDM(userId, 'hi')")).toEqual([])
    expect(raw('app/router.ts', '// never call gateway.send directly')).toEqual([])
  })
})

describe('check-owners: explicit `any` in production code', () => {
  const anyHits = (path: string, ...lines: string[]) => hits(path, ...lines).filter(v => v.includes('explicit `any` in production code'))

  test('catches all TypeScript `any` forms including unions, intersections, tuples, aliases, and nested templates', () => {
    const forms = [
      'function f(x: any) {}',
      'const y = x as any',
      'const p: Promise<any> = fetch()',
      'type M = Record<string, any>',
      'type List = any[]',
      'type Alias = any',
      'type Fn = () => any',
      'type U = string | any',
      'type I = A & any',
      'type Tup = [any, string]',
      'type Rest = [...any[]]',
      'type Cond<T> = T extends string ? any : never',
      'type K = keyof any',
      'type Nested = Array<string | any>',
      'const v = obj satisfies any',
      'const url = `https://x/${(ch as any).guildId}`',
      'const deep = `a ${`b ${(x as any).y}`}`',
    ]
    for (const line of forms) {
      expect(anyHits('gateways/slack.ts', line), line).toHaveLength(1)
    }
  })

  test('regex literals containing backticks, quotes, or escaped slashes do not hide later `any`s', () => {
    expect(anyHits('gateways/slack.ts', 'const a = s.replace(/[*~`]/g, "")', 'const x: any = 1')).toHaveLength(1)
    expect(anyHits('gateways/slack.ts', 'const a = s.replace(/[\\p{C}`]+/gu, " ")', 'let d: any')).toHaveLength(1)
    expect(anyHits('gateways/slack.ts', 'const p = `x/${s.replace(/^\\.\\//, "")}`', 'arr.map((e: any) => e)')).toHaveLength(1)
  })

  test('ignores prose inside strings, template text, comments, tests, and non-type identifiers', () => {
    expect(anyHits('shared/tool-definitions.ts', "const desc = '(main: any)'")).toEqual([])
    expect(anyHits('connectors/slack/watch.ts', "const mode = flag ? 'ambient' : 'any'")).toEqual([])
    expect(anyHits('app/router.ts', 'const msg = `prefix: any suffix`')).toEqual([])
    expect(anyHits('app/router.ts', '// x: any', '/* x as any */')).toEqual([])
    expect(anyHits('app/router.ts', 'const obj = { any: 1 }; obj.any; const any = 1')).toEqual([])
    expect(anyHits('daemon/__tests__/foo.test.ts', 'const x: any = 1')).toEqual([])
  })

  test('enforces exact self-tightening cap on capped legacy files', () => {
    const anyRule = RULES.find(r => r.name === 'explicit `any` in production code')!
    const capped = [{ ...anyRule, max: { 'app/legacy.ts': 2 } }]
    const checkCapped = (...lines: string[]) => violations([file('app/legacy.ts', ...lines)], capped)
    expect(checkCapped('const v0: any = 0', 'const v1: any = 1')).toEqual([])
    const over = checkCapped('const v0: any = 0', 'const v1: any = 1', 'const extra: any = 2')
    expect(over).toHaveLength(1)
    expect(over[0]).toContain('max 2')
    const under = checkCapped('const v0: any = 0')
    expect(under).toHaveLength(1)
    expect(under[0]).toContain('lower the cap')
  })
})

describe('check-owners: a tmux target is exact', () => {
  const hits = (path: string, ...lines: string[]) => violations([file(path, ...lines)]).filter(v => v.includes('tmux target by a bare name'))
  test('a bare name is caught: an argv, a shell string, a script, a wrapped call, `=name` with no colon, each target of a call', () => {
    expect(hits('sessions/x.ts', "tmuxSync(['kill-session', '-t', info.tmuxName])")).toHaveLength(1)
    expect(hits('cli/helpers.ts', "execFileSync('tmux', ['list-panes', '-t', name, '-F', '#{pane_pid}'])")).toHaveLength(1)
    expect(hits('cli/peek.ts', 'tmux(`tmux set-option -u -t ${shq(session.name)} window-size`)')).toHaveLength(1)
    expect(hits('x.sh', 'if tmux has-session -t "$SESSION" 2>/dev/null; then')).toHaveLength(1)
    expect(hits('app/x.ts', "tmuxAsync(['display', '-t', tmuxName, '-p', '#{window_activity}'], 2_000)")).toHaveLength(1)   // tmux's short name
    expect(hits('app/x.ts', "tmuxSync(['capturep', '-p', '-t', tmuxName])", "tmuxSync(['clear-history', '-t', tmuxName])")).toHaveLength(2)
    expect(hits('sessions/x.ts', "run(['send-keys',", "  '-t',", '  pane])')).toHaveLength(1)
    expect(hits('sessions/x.ts', "tmuxSync(['new-window', '-t', `=${name}`])")).toHaveLength(1)
    expect(hits('cli/peek.ts', 'tmux(`tmux link-window -s ${shq(s.name)} -t ${exactPeek()}`)')).toHaveLength(1)
    expect(hits('cli/peek.ts', 'tmux(`tmux link-window -s ${shq(exactTarget(s.name))} -t ${p}`)')).toHaveLength(1)
  })
  test('an exact target, a name that says it holds one, and a pane id are fine', () => {
    expect(hits('sessions/x.ts', "tmuxSync(['kill-session', '-t', exactTarget(info.tmuxName)])", "run(['send-keys', '-t', exactPane, 'Escape'])", "run(['send-keys', '-t', pinned.paneId, 'Enter'])")).toEqual([])
    expect(hits('cli/peek.ts', 'tmux(`tmux link-window -s ${shq(exactTarget(s.name))} -t ${exactPeek()}`)')).toEqual([])
    expect(hits('x.sh', 'tmux has-session -t "=$SESSION:"', 'tmux has-session -t "=${SESSION}:"')).toEqual([])
  })
  test('other uses of -t and -s are not tmux targets', () => {
    expect(hits('sessions/x.ts', "tmuxSync(['has-session', '-t', exactTarget(n)])", "spawn(SSH_BIN, ['-t', via])")).toEqual([])
    expect(hits('sessions/x.ts', "tmuxSync(['kill-session', '-t', exactTarget(n)])", "tmuxNewSession(['new-session', '-d', '-s', n])")).toEqual([])
    expect(hits('app/x.ts', 'const reply = `View in any terminal: \\`tmux attach -t ${name}\\``')).toEqual([])
    expect(hits('app/x.ts', "tmuxSync(['has-session', '-t', exactTarget(n)])", "execFileSync('gh', ['api', '-t', template])")).toEqual([])
    expect(hits('mod/x.ts', "const FLAGS = new Set(['-q', '-t', '--template'])")).toEqual([])
  })
})
