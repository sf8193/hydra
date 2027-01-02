// A folder hydra pre-approves must start with no trust dialog, so its trust is written under the key Claude Code looks up:
// the folder as the disk spells it (Claude takes it from getcwd() and matches keys case-sensitively). Never the git
// repository around it: the folder's own key is enough, and the root would trust every session in the repository.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CLAUDE_CONFIG } from '../../infra/config.js'
import { claudeTrustKeys, preApproveClaudeTrust } from '../../app/lifecycle/channel.js'
import { claudeTrusts } from '../../infra/claude-trust.js'
import { prepareSpawnWorkspace } from '../../app/lifecycle/spawn-workspace.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

process.stderr.write = (() => true) as any

const configFile = join(CLAUDE_CONFIG, '.claude.json')
let root: string
let saved: string | undefined
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'trust-keys-')))
  mkdirSync(CLAUDE_CONFIG, { recursive: true })
  saved = existsSync(configFile) ? readFileSync(configFile, 'utf8') : undefined
  writeFileSync(configFile, JSON.stringify({ projects: {} }))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (saved === undefined) rmSync(configFile, { force: true })
  else writeFileSync(configFile, saved)
})
const trusted = (): string[] => Object.entries(JSON.parse(readFileSync(configFile, 'utf8')).projects as Record<string, any>)
  .filter(([, v]) => v.hasTrustDialogAccepted === true).map(([k]) => k)

// Linux (CI) volumes are case-sensitive: there, a path in another case is another folder, and this case cannot arise.
const caseInsensitive = (() => { const d = mkdtempSync(join(tmpdir(), 'case-probe-')); try { return existsSync(d.toUpperCase()) } finally { rmSync(d, { recursive: true, force: true }) } })()

// Guards: a conversation resumed under another config dir held at Claude's trust dialog.
test('a resume trusts the folder it launches in', async () => {
  const was = process.env.SPAWN_CWD
  process.env.SPAWN_CWD = root
  try { await prepareSpawnWorkspace({ host: LOCAL_HOST, threadId: 't', tmuxName: 'r', sessionName: 'r', continuing: true, initialLaunchCwd: root, opts: undefined }) }
  finally { if (was === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = was }
  expect(trusted()).toContain(root)
})

// Guards: a moved fork, launched outside its worktree, losing hold of it, so a later kill left or destroyed the wrong one.
test('a resume keeps the worktree it was handed, wherever it launches', async () => {
  const reuseWorktree = { repo: root, path: join(root, 'wt'), branch: 'wt/x' }
  mkdirSync(reuseWorktree.path)
  const was = process.env.SPAWN_CWD
  process.env.SPAWN_CWD = root
  try {
    const made = await prepareSpawnWorkspace({ host: LOCAL_HOST, threadId: 't', tmuxName: 'r', sessionName: 'r', continuing: true, initialLaunchCwd: root, reuseWorktree, opts: { resumeFrom: 'uuid' } })
    expect(made).toMatchObject({ worktree: reuseWorktree, effectiveCwd: root })
  } finally { if (was === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = was }
})

describe('the keys a folder is trusted under', () => {
  test.skipIf(!caseInsensitive)('a workdir spelled in another case than the disk gets a key in the on-disk case (on this volume)', () => {
    mkdirSync(join(root, 'Projects', 'proj'), { recursive: true })
    preApproveClaudeTrust([join(root, 'projects', 'proj')], 'workdir')
    expect(trusted()).toContain(join(root, 'Projects', 'proj'))
  })

  test('the on-disk spelling is written beside the given one, whatever the volume (the disk read is injected)', () => {
    const disk = (p: string) => p.replace('/projects/', '/Projects/')
    expect(claudeTrustKeys('/x/projects/proj', '/home/u', disk)).toEqual(['/x/projects/proj', '/x/Projects/proj'])
  })

  test('a workdir reached through a link gets a key for the folder it leads to', () => {
    mkdirSync(join(root, 'real'))
    symlinkSync(join(root, 'real'), join(root, 'link'))
    preApproveClaudeTrust([join(root, 'link')], 'workdir')
    expect(trusted()).toContain(join(root, 'real'))
  })

  test('a workdir inside a git repository is trusted alone: the repository root is never written', () => {
    mkdirSync(join(root, 'repo', '.git'), { recursive: true })
    mkdirSync(join(root, 'repo', 'sub', 'deeper'), { recursive: true })
    preApproveClaudeTrust([join(root, 'repo', 'sub', 'deeper')], 'workdir')
    expect(trusted()).toEqual([join(root, 'repo', 'sub', 'deeper')])
  })

  test('a folder outside any repository gets only its own key', () => {
    mkdirSync(join(root, 'plain'))
    expect(claudeTrustKeys(join(root, 'plain'))).toEqual([join(root, 'plain')])
  })

  test('never the home folder or the disk, even when home is a repository a workdir sits in', () => {
    const home = join(root, 'home')
    mkdirSync(join(home, '.git'), { recursive: true })
    mkdirSync(join(home, 'work'))
    expect(claudeTrustKeys(home, home)).toEqual([])
    expect(claudeTrustKeys('/', home)).toEqual([])
    expect(claudeTrustKeys(join(home, 'work'), home)).toEqual([join(home, 'work')])
  })

  test('a workdir Claude already knows keeps its own tools and servers', () => {
    mkdirSync(join(root, 'w'))
    writeFileSync(configFile, JSON.stringify({ projects: { [join(root, 'w')]: { allowedTools: ['Read'], mcpServers: { y: {} } } } }))
    preApproveClaudeTrust([join(root, 'w')], 'workdir')
    expect(JSON.parse(readFileSync(configFile, 'utf8')).projects[join(root, 'w')]).toMatchObject({ allowedTools: ['Read'], mcpServers: { y: {} }, hasTrustDialogAccepted: true })
  })
})

// What the CLI did in each layout (Claude Code 2.1.358, run in throwaway config folders): no trust dialog where this says true.
// Deliberately stricter in one: Claude honours a recorded home folder or `/`, and hydra does not.
describe('whether Claude already trusts a folder', () => {
  const trust = (...folders: string[]) => writeFileSync(configFile, JSON.stringify({ projects: Object.fromEntries(folders.map(f => [f, { hasTrustDialogAccepted: true }])) }))
  const folder = (...parts: string[]) => { const d = join(root, ...parts); mkdirSync(d, { recursive: true }); return d }
  const trusts = (path: string, home?: string) => claudeTrusts(path, CLAUDE_CONFIG, home)

  test('its own entry, or outside a repository any folder above it', () => {
    const deep = folder('top', 'a', 'b')
    expect(trusts(deep)).toBe(false)
    trust(deep); expect(trusts(deep)).toBe(true)
    trust(join(root, 'top')); expect(trusts(deep)).toBe(true)
    trust(folder('top', 'a', 'other')); expect(trusts(deep)).toBe(false)
  })

  test('inside a repository, up to its root and no further', () => {
    folder('top', 'repo', '.git')
    const sub = folder('top', 'repo', 'sub')
    trust(join(root, 'top', 'repo')); expect(trusts(sub)).toBe(true)
    trust(join(root, 'top')); expect([trusts(sub), trusts(join(root, 'top', 'repo'))]).toEqual([false, false])
  })

  test('in a git worktree, its main repository\'s entry counts, but only when that repository lists the worktree', () => {
    const evil = folder('evil')
    const repo = folder('repo'), entry = folder('repo', '.git', 'worktrees', 'wt'), wt = folder('wt')
    writeFileSync(join(wt, '.git'), `gitdir: ${entry}\n`)
    trust(repo)
    expect(trusts(wt)).toBe(false)   // a `.git` file that names a trusted repository is only a claim
    writeFileSync(join(entry, 'gitdir'), `${join(wt, '.git')}\n`)
    expect(trusts(wt)).toBe(false)   // no commondir: the entry does not say whose worktree it is
    writeFileSync(join(entry, 'commondir'), `${folder('other', '.git')}\n`)
    expect(trusts(wt)).toBe(false)
    writeFileSync(join(entry, 'commondir'), '../..\n')
    expect(trusts(wt)).toBe(true)
    symlinkSync(join(wt, '.git'), join(evil, '.git'))
    expect(trusts(evil)).toBe(false)   // another folder, linked to the worktree's `.git`: the repository lists `wt`, not it
    writeFileSync(join(wt, '.git'), `x\ngitdir: ${entry}\n`)
    expect(trusts(wt)).toBe(false)   // `gitdir:` counts only as the first line
  })

  test('a folder reached through a link is judged by where it leads', () => {
    const real = folder('real'); symlinkSync(real, join(root, 'link'))
    trust(join(root, 'link')); expect(trusts(join(root, 'link'))).toBe(false)
    trust(real); expect(trusts(join(root, 'link'))).toBe(true)
  })

  test('never through the home folder or the disk, and not at all when the config cannot be read', () => {
    const home = folder('home'), work = folder('home', 'work')
    trust(home, '/'); expect(trusts(work, home)).toBe(false)
    writeFileSync(configFile, 'not json'); expect(trusts(work, home)).toBe(false)
  })
})
