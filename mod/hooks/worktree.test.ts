import { expect, test } from 'claude-code/testing'
import { addedWorktrees } from './watch.ts'

const add = (c: string) => addedWorktrees(c, '/w/proj', '/home/u')

// Regression guarded: the mod reports the wrong folder (or none), so a killed session's worktree is never recorded.
test('plain, -b, -C, ~, relative and cd forms each give the folder git creates', () => {
  expect(add('git worktree add ~/angellist/.worktrees/t-x -b sf/x')).toEqual(['/home/u/angellist/.worktrees/t-x'])
  expect(add('git worktree add -b sf/x ../wt/x main')).toEqual(['/w/wt/x'])
  expect(add('git -C /r worktree add --detach "/tmp/a b"')).toEqual(['/tmp/a b'])
  expect(add('cd /r && git worktree add wt')).toEqual(['/r/wt'])
})

// Regression guarded: a worktree made through a common spelling of the command is never recorded.
test('an env prefix, --no-pager, -c, a subshell and a trailing paren still name the folder', () => {
  expect(add('FOO=1 git worktree add /a')).toEqual(['/a'])
  expect(add('git --no-pager worktree add /a')).toEqual(['/a'])
  expect(add('git -c core.x=1 worktree add /a')).toEqual(['/a'])
  expect(add('(cd /r && git worktree add wt)')).toEqual(['/r/wt'])
})

// Regression guarded: text that only mentions the command, or a path the mod cannot know, is reported as a worktree.
test('grep, other git verbs and an unresolvable variable report nothing', () => {
  expect(add('grep "git worktree add" notes.md')).toEqual([])
  expect(add('git worktree list')).toEqual([])
  expect(add('echo worktree add /tmp/x')).toEqual([])
  expect(add('git worktree add $DIR/x')).toEqual([])
})

// What the Bash call does to the filesystem and the session directory; the mod reports through adopt_worktree.
async function run($: any, on: any, command: string, opts: { before?: string[]; creates?: string[]; cwds?: string[]; logs?: string[] } = {}): Promise<string[]> {
  const exists = new Set(opts.before ?? [])
  const cwds = [...(opts.cwds ?? ['/w'])]
  const sent: string[] = []
  on('tool.call', () => { for (const p of opts.creates ?? []) exists.add(p); cwds.length > 1 && cwds.shift(); return { result: { stdout: 'ok' }, text: 'ok' } })
  on('session.cwd', () => ({ value: cwds[0] }))
  on('env.get', () => ({ value: '/home/u' }))
  on('fs.exists', (_$: any, e: any) => ({ value: exists.has(e.path) }))
  on('ui.log', (_$: any, e: any) => { opts.logs?.push(JSON.stringify(e)); return { value: undefined } })
  on('mcp.call', (_$: any, e: any) => { sent.push(e.args?.path); return { deny: 'refused' } })
  const r = await $.tool.call({ tool: 'Bash', command })
  expect(r.text).toBe('ok') // the model still sees the command's own output; a refused adopt_worktree does not break it
  return sent
}

// Regression guarded: `git worktree add P ...; cd P && ...` exits 0 though P already existed (a live session's folder), so adopting
// on the command's text would remove a folder this session never made.
test('a folder the command made is reported', async ($, on) => {
  expect(await run($, on, 'git worktree add /tmp/wt-a -b sf/a', { creates: ['/tmp/wt-a'] })).toEqual(['/tmp/wt-a'])
})
test('a folder that existed before the command is not reported', async ($, on) => {
  expect(await run($, on, 'git worktree add /tmp/wt-a -b sf/a', { before: ['/tmp/wt-a'], creates: ['/tmp/wt-a'] })).toEqual([])
})

// Regression guarded: text that mentions the command (echo, heredoc) names a folder that never appears.
test('a command that names a folder but makes none reports nothing', async ($, on) => {
  expect(await run($, on, 'git worktree add /tmp/wt-a -b sf/a', {})).toEqual([])
})

// Regression guarded: reading the directory after the command resolves a relative path against where a `cd` in it ended up.
test('a relative path resolves against the directory the command started in', async ($, on) => {
  expect(await run($, on, 'git worktree add rel', { cwds: ['/w', '/elsewhere'], creates: ['/w/rel'] })).toEqual(['/w/rel'])
})

// Regression guarded: a refused adoption is swallowed, so the session never learns its folder will not be removed at kill.
test('a refused adoption is logged with its path', async ($, on) => {
  const logs: string[] = []
  await run($, on, 'git worktree add /tmp/wt-a -b sf/a', { creates: ['/tmp/wt-a'], logs })
  expect(logs.join('\n')).toContain('adopt_worktree /tmp/wt-a')
})
