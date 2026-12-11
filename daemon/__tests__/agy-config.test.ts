import { expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { claudeLinks, copyClaudeMcpServers, linkClaudeCustomizations, registerHydraHooks, registerHydraTools } from '../../engines/agy-config.js'

const fresh = () => join(mkdtempSync(join(tmpdir(), 'agy-mcp-')), 'config', 'mcp_config.json')
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'))

test('a missing file gets the hydra entry: this checkout\'s tool server, run by the daemon\'s bun', () => {
  const f = fresh()
  registerHydraTools(f)
  const { command, args } = read(f).mcpServers.hydra
  expect(command).toBe(process.execPath)
  expect(args).toHaveLength(1)
  expect(args[0]).toEndWith('/engines/codex-mcp-server.ts')
})

test('an empty file, as agy itself leaves mcp_config.json, gets the entries like a missing one', () => {
  const m = fresh(), h = fresh()
  for (const f of [m, h]) { registerHydraTools(f); writeFileSync(f, '') }
  registerHydraTools(m)
  registerHydraHooks(h)
  expect(read(m).mcpServers.hydra.args[0]).toEndWith('/engines/codex-mcp-server.ts')
  expect(Object.keys(read(h).hydra)).toEqual(['SessionStart', 'PreInvocation', 'Stop'])
})

test('the operator\'s other servers and the hydra entry\'s other keys are kept; a stale hydra path is replaced', () => {
  const f = fresh(), first = fresh()
  registerHydraTools(first)
  registerHydraTools(f)   // makes the folder
  writeFileSync(f, JSON.stringify({ mcpServers: { fs: { command: 'npx' }, hydra: { command: process.execPath, args: ['/old/codex-mcp-server.ts'], disabled: false } } }))
  registerHydraTools(f)
  const { fs, hydra } = read(f).mcpServers
  expect(fs).toEqual({ command: 'npx' })
  expect(hydra.args).toEqual([read(first).mcpServers.hydra.args[0]])   // this checkout's path, not /old/...
  expect(hydra.disabled).toBe(false)
})

test('an entry already right is not rewritten', () => {
  const f = fresh()
  registerHydraTools(f)
  const before = readFileSync(f, 'utf8')
  writeFileSync(f, before + '\n')   // a trailing newline more: a rewrite would drop it
  registerHydraTools(f)
  expect(readFileSync(f, 'utf8')).toBe(before + '\n')
})

test('a file that is not JSON is an error, and is left as it was', () => {
  const f = fresh()
  registerHydraTools(f)
  writeFileSync(f, '{ not json')
  expect(() => registerHydraTools(f)).toThrow()
  expect(readFileSync(f, 'utf8')).toBe('{ not json')
})

test('the hook group covers the session start, each model call and each stop, with this checkout\'s script; the operator\'s other groups are kept', () => {
  const f = fresh()
  registerHydraHooks(f)
  writeFileSync(f, JSON.stringify({ ...read(f), mine: { Stop: [{ command: 'echo' }] } }))
  registerHydraHooks(f)
  const { hydra, mine } = read(f)
  expect(Object.keys(hydra)).toEqual(['SessionStart', 'PreInvocation', 'Stop'])
  for (const [event, [handler]] of Object.entries<any>(hydra)) {
    expect(handler.type).toBe('command')
    expect(handler.command).toContain(`/engines/agy-hook.ts' ${event}`)
  }
  expect(mine).toEqual({ Stop: [{ command: 'echo' }] })
})

test('a stale hook group is replaced, a right one is not rewritten, and a file that is not JSON is an error', () => {
  const f = fresh()
  registerHydraHooks(f)
  writeFileSync(f, JSON.stringify({ hydra: { Stop: [{ type: 'command', command: 'old' }] } }))
  registerHydraHooks(f)
  expect(read(f).hydra.Stop[0].command).not.toBe('old')
  const before = readFileSync(f, 'utf8')
  writeFileSync(f, before + '\n')
  registerHydraHooks(f)
  expect(readFileSync(f, 'utf8')).toBe(before + '\n')
  writeFileSync(f, '{ no')
  expect(() => registerHydraHooks(f)).toThrow()
})

const home = () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-links-'))
  const claude = join(root, 'claude'), config = join(root, 'gemini', 'config'), skills = join(config, 'skills'), rules = join(root, 'gemini', 'GEMINI.md')
  const ledger = join(config, 'hydra-links.json')
  return { root, claude, config, skills, rules, ledger, link: (from: string | null = claude) => linkClaudeCustomizations(config, from) }
}
const logged = (run: () => void): string => {
  const lines: string[] = [], write = process.stderr.write
  process.stderr.write = ((line: string) => { lines.push(line); return true }) as typeof process.stderr.write
  try { run() } finally { process.stderr.write = write }
  return lines.join('')
}
const skill = (claude: string, name: string) => { mkdirSync(join(claude, 'skills', name), { recursive: true }); writeFileSync(join(claude, 'skills', name, 'SKILL.md'), name) }

test('each Claude skill with a SKILL.md is linked into agy\'s skills folder; a folder without one is not', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(join(h.claude, 'skills', 'treasury', 'nested'), { recursive: true })
  writeFileSync(join(h.claude, 'skills', 'treasury', 'nested', 'SKILL.md'), 'x')
  h.link()
  expect(readlinkSync(join(h.skills, 'retro'))).toBe(join(h.claude, 'skills', 'retro'))
  expect(readFileSync(join(h.skills, 'retro', 'SKILL.md'), 'utf8')).toBe('retro')
  expect(readdirSync(h.skills)).toEqual(['retro'])
})

test('a skill that is itself a link, as namespaced skills are, is linked too', () => {
  const h = home()
  skill(h.claude, 'team-ops/bump')
  symlinkSync('team-ops/bump', join(h.claude, 'skills', 'bump'))
  h.link()
  expect(readFileSync(join(h.skills, 'bump', 'SKILL.md'), 'utf8')).toBe('team-ops/bump')
})

test('a real folder, a real file or another link already at a skill\'s name is left as it was', () => {
  const h = home()
  for (const n of ['dir', 'file', 'foreign', 'working']) skill(h.claude, n)
  mkdirSync(join(h.skills, 'dir'), { recursive: true })
  writeFileSync(join(h.skills, 'file'), 'mine')
  symlinkSync('/nowhere/else', join(h.skills, 'foreign'))
  symlinkSync(join(h.root, 'elsewhere', 'skills', 'working'), join(h.skills, 'working'))
  mkdirSync(join(h.root, 'elsewhere', 'skills', 'working'), { recursive: true })
  expect(logged(() => h.link())).toBe('')
  expect(lstatSync(join(h.skills, 'dir')).isDirectory()).toBe(true)
  expect(readFileSync(join(h.skills, 'file'), 'utf8')).toBe('mine')
  expect(readlinkSync(join(h.skills, 'foreign'))).toBe('/nowhere/else')
  expect(readlinkSync(join(h.skills, 'working'))).toBe(join(h.root, 'elsewhere', 'skills', 'working'))
})

test('another broken link at a skill\'s name is left as it was, whatever it points at', () => {
  const h = home()
  const kept = { a: 'old/skills/a', b: join(h.root, 'old', 'skills', 'b'), c: join(h.root, 'old', 'group', 'c') }
  mkdirSync(h.skills, { recursive: true })
  for (const [name, target] of Object.entries(kept)) { skill(h.claude, name); symlinkSync(target, join(h.skills, name)) }
  h.link()
  for (const [name, target] of Object.entries(kept)) expect(readlinkSync(join(h.skills, name))).toBe(target)
})

test('hydra\'s own links follow the Claude config folder when it moves; another link there is not taken', () => {
  const h = home(), moved = join(h.root, 'claude-2')
  for (const dir of [h.claude, moved]) { skill(dir, 'retro'); writeFileSync(join(dir, 'CLAUDE.md'), 'rules') }
  skill(moved, 'theirs')
  mkdirSync(h.skills, { recursive: true })
  symlinkSync(join(h.root, 'mine'), join(h.skills, 'theirs'))
  h.link()
  h.link(moved)
  expect(readlinkSync(join(h.skills, 'retro'))).toBe(join(moved, 'skills', 'retro'))
  expect(readlinkSync(h.rules)).toBe(join(moved, 'CLAUDE.md'))
  expect(readlinkSync(join(h.skills, 'theirs'))).toBe(join(h.root, 'mine'))
})

test('a link of hydra\'s that is deleted comes back at the next launch, and a gone skill\'s entry is forgotten', () => {
  const h = home()
  skill(h.claude, 'retro')
  skill(h.claude, 'old')
  writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
  h.link()
  for (const path of [join(h.skills, 'retro'), join(h.skills, 'old'), h.rules]) rmSync(path)
  rmSync(join(h.claude, 'skills', 'old'), { recursive: true })
  h.link()
  expect(readlinkSync(join(h.skills, 'retro'))).toBe(join(h.claude, 'skills', 'retro'))
  expect(readlinkSync(h.rules)).toBe(join(h.claude, 'CLAUDE.md'))
  expect(JSON.parse(readFileSync(h.ledger, 'utf8'))).toEqual({ [join(h.skills, 'retro')]: join(h.claude, 'skills', 'retro'), [h.rules]: join(h.claude, 'CLAUDE.md') })
})

test('links removed by switching off while the ledger could not be written come back when switched on', () => {
  const h = home()
  skill(h.claude, 'retro')
  h.link()
  const kept = readFileSync(h.ledger, 'utf8')
  h.link(null)
  writeFileSync(h.ledger, kept)
  h.link()
  expect(readlinkSync(join(h.skills, 'retro'))).toBe(join(h.claude, 'skills', 'retro'))
})

test('when a Claude skill is gone, hydra\'s link to it is removed; a link the operator put there instead is kept', () => {
  const h = home()
  skill(h.claude, 'retro')
  skill(h.claude, 'replaced')
  h.link()
  rmSync(join(h.claude, 'skills'), { recursive: true })
  rmSync(join(h.skills, 'replaced'))
  symlinkSync(join(h.root, 'mine'), join(h.skills, 'replaced'))
  h.link()
  expect(readdirSync(h.skills)).toEqual(['replaced'])
  expect(readlinkSync(join(h.skills, 'replaced'))).toBe(join(h.root, 'mine'))
  expect(JSON.parse(readFileSync(h.ledger, 'utf8'))).toEqual({})
})

test('GEMINI.md is linked to CLAUDE.md only while there is none, and not to a CLAUDE.md that does not exist', () => {
  const h = home()
  h.link()
  expect(lstatSync(h.rules, { throwIfNoEntry: false })).toBeUndefined()
  mkdirSync(h.claude, { recursive: true })
  writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
  h.link()
  expect(readlinkSync(h.rules)).toBe(join(h.claude, 'CLAUDE.md'))
  const other = home()
  mkdirSync(other.claude, { recursive: true })
  writeFileSync(join(other.claude, 'CLAUDE.md'), 'rules')
  mkdirSync(dirname(other.rules), { recursive: true })
  writeFileSync(other.rules, 'my gemini rules')
  other.link()
  expect(lstatSync(other.rules).isSymbolicLink()).toBe(false)
  expect(readFileSync(other.rules, 'utf8')).toBe('my gemini rules')
})

test('a second run plans nothing', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(h.claude, { recursive: true })
  writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
  h.link()
  expect(claudeLinks(h.config, h.claude, JSON.parse(readFileSync(h.ledger, 'utf8')))).toEqual([])
})

test('with nothing to link, no ledger is written', () => {
  const h = home()
  mkdirSync(h.config, { recursive: true })
  h.link()
  expect(lstatSync(h.ledger, { throwIfNoEntry: false })).toBeUndefined()
})

test('an agy config path that cannot be read is logged, never thrown', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(join(h.root, 'gemini'), { recursive: true })
  writeFileSync(h.config, 'not a folder')
  expect(logged(() => h.link())).toContain("could not check its links to Claude's skills and CLAUDE.md")
})

test('a ledger that is not JSON is logged, and nothing is linked', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(h.config, { recursive: true })
  writeFileSync(h.ledger, '{ not json')
  expect(logged(() => h.link())).toContain("could not check its links")
  expect(lstatSync(join(h.skills, 'retro'), { throwIfNoEntry: false })).toBeUndefined()
})

test('a ledger that is JSON but not a map of links is logged, left as it was, and nothing is linked', () => {
  for (const text of ['[]', 'null', '{"x": 1}']) {
    const h = home()
    skill(h.claude, 'retro')
    mkdirSync(h.config, { recursive: true })
    writeFileSync(h.ledger, text)
    expect(logged(() => h.link())).toContain(`${h.ledger} is not a map of link paths to their targets`)
    expect(lstatSync(join(h.skills, 'retro'), { throwIfNoEntry: false })).toBeUndefined()
    expect(readFileSync(h.ledger, 'utf8')).toBe(text)
  }
})

test('a link that is already exactly hydra\'s, with no ledger entry (a lost ledger, or one whose write failed), is recorded and then managed', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(h.skills, { recursive: true })
  symlinkSync(join(h.claude, 'skills', 'retro'), join(h.skills, 'retro'))
  expect(logged(() => h.link())).toBe(`daemon: agy: recorded ${join(h.skills, 'retro')}, already linked to ${join(h.claude, 'skills', 'retro')}\n`)
  expect(JSON.parse(readFileSync(h.ledger, 'utf8'))).toEqual({ [join(h.skills, 'retro')]: join(h.claude, 'skills', 'retro') })
  rmSync(join(h.claude, 'skills', 'retro'), { recursive: true })
  h.link()
  expect(lstatSync(join(h.skills, 'retro'), { throwIfNoEntry: false })).toBeUndefined()
})

test('links repointed while the ledger could not be written are recorded at the next launch, and still follow the next move', () => {
  const h = home(), moved = join(h.root, 'claude2'), again = join(h.root, 'claude3')
  for (const dir of [h.claude, moved, again]) skill(dir, 'retro')
  h.link()
  writeFileSync(h.ledger, JSON.stringify({ [join(h.skills, 'retro')]: join(h.claude, 'skills', 'retro') }))
  rmSync(join(h.skills, 'retro'))
  symlinkSync(join(moved, 'skills', 'retro'), join(h.skills, 'retro'))
  h.link(moved)
  expect(JSON.parse(readFileSync(h.ledger, 'utf8'))).toEqual({ [join(h.skills, 'retro')]: join(moved, 'skills', 'retro') })
  h.link(again)
  expect(readlinkSync(join(h.skills, 'retro'))).toBe(join(again, 'skills', 'retro'))
})

test('switched off, hydra removes the links that are still its own, keeps what the operator replaced, and links nothing new', () => {
  const h = home()
  for (const n of ['retro', 'mine']) skill(h.claude, n)
  mkdirSync(h.claude, { recursive: true })
  writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
  h.link()
  rmSync(join(h.skills, 'mine'))
  writeFileSync(join(h.skills, 'mine'), 'mine')
  skill(h.claude, 'later')
  h.link(null)
  expect(lstatSync(join(h.skills, 'retro'), { throwIfNoEntry: false })).toBeUndefined()
  expect(lstatSync(h.rules, { throwIfNoEntry: false })).toBeUndefined()
  expect(readFileSync(join(h.skills, 'mine'), 'utf8')).toBe('mine')
  expect(lstatSync(join(h.skills, 'later'), { throwIfNoEntry: false })).toBeUndefined()
  expect(JSON.parse(readFileSync(h.ledger, 'utf8'))).toEqual({})
})

test('switched off with no ledger, nothing is touched or written', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(h.skills, { recursive: true })
  symlinkSync(join(h.claude, 'skills', 'retro'), join(h.skills, 'retro'))
  expect(logged(() => h.link(null))).toBe('')
  expect(readlinkSync(join(h.skills, 'retro'))).toBe(join(h.claude, 'skills', 'retro'))
  expect(lstatSync(h.ledger, { throwIfNoEntry: false })).toBeUndefined()
})

test('a ledger entry outside where hydra puts links is never acted on', () => {
  const h = home()
  const victim = join(h.root, 'elsewhere', 'victim'), target = join(h.root, 'target'), nested = join(h.skills, 'group', 'deep')
  mkdirSync(dirname(victim), { recursive: true })
  mkdirSync(dirname(nested), { recursive: true })
  symlinkSync(target, victim)
  symlinkSync(target, nested)
  writeFileSync(h.ledger, JSON.stringify({ [victim]: target, [nested]: target }))
  for (const from of [h.claude, null]) h.link(from)
  expect(readlinkSync(victim)).toBe(target)
  expect(readlinkSync(nested)).toBe(target)
})

test.skipIf(process.getuid?.() === 0)('one link that fails is logged and the others are still made', () => {
  const h = home()
  skill(h.claude, 'retro')
  mkdirSync(h.claude, { recursive: true })
  writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
  mkdirSync(h.skills, { recursive: true })
  chmodSync(h.skills, 0o500)
  let log = ''
  try { log = logged(() => h.link()) } finally { chmodSync(h.skills, 0o700) }
  expect(log).toContain(`could not link ${join(h.skills, 'retro')}`)
  expect(readlinkSync(h.rules)).toBe(join(h.claude, 'CLAUDE.md'))
})

test('GEMINI.md is not linked while agy has global rules in any of its other files, even a broken link', () => {
  for (const file of ['AGENTS.md', 'config/GEMINI.md', 'config/AGENTS.md', 'config/rules', 'broken']) {
    const h = home()
    mkdirSync(h.claude, { recursive: true })
    writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
    mkdirSync(h.config, { recursive: true })
    if (file === 'broken') symlinkSync('/nowhere/AGENTS.md', join(h.root, 'gemini', 'AGENTS.md'))
    else writeFileSync(join(h.root, 'gemini', file), 'mine')
    h.link()
    expect(lstatSync(h.rules, { throwIfNoEntry: false })).toBeUndefined()
  }
})

test('hydra\'s GEMINI.md link is removed once agy has global rules of the operator\'s own', () => {
  const h = home()
  mkdirSync(h.claude, { recursive: true })
  writeFileSync(join(h.claude, 'CLAUDE.md'), 'rules')
  h.link()
  writeFileSync(join(h.root, 'gemini', 'AGENTS.md'), 'mine')
  h.link()
  expect(lstatSync(h.rules, { throwIfNoEntry: false })).toBeUndefined()
})

test('each link hydra makes or removes is logged once', () => {
  const h = home()
  skill(h.claude, 'retro')
  expect(logged(() => h.link())).toBe(`daemon: agy: linked ${join(h.skills, 'retro')} to ${join(h.claude, 'skills', 'retro')}\n`)
  expect(logged(() => h.link())).toBe('')
  rmSync(join(h.claude, 'skills'), { recursive: true })
  expect(logged(() => h.link())).toBe(`daemon: agy: removed ${join(h.skills, 'retro')}\n`)
})

test('a file the operator put in place of hydra\'s link is never removed or repointed', () => {
  const h = home(), moved = join(h.root, 'claude-2')
  skill(h.claude, 'retro')
  skill(h.claude, 'gone')
  skill(moved, 'retro')
  skill(moved, 'fresh')
  h.link()
  for (const name of ['retro', 'gone']) { rmSync(join(h.skills, name)); writeFileSync(join(h.skills, name), 'mine') }
  h.link(moved)
  for (const name of ['retro', 'gone']) expect(readFileSync(join(h.skills, name), 'utf8')).toBe('mine')
  expect(readlinkSync(join(h.skills, 'fresh'))).toBe(join(moved, 'skills', 'fresh'))
})

const mcpHome = (claudeServers?: Record<string, unknown>, agyServers?: Record<string, unknown>) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-claude-mcp-'))
  const claude = join(root, 'claude'), config = join(root, 'gemini', 'config')
  const file = join(config, 'mcp_config.json'), ledger = join(config, 'hydra-mcp-servers.json')
  mkdirSync(claude, { recursive: true }); mkdirSync(config, { recursive: true })
  const setClaude = (servers: Record<string, unknown>) => writeFileSync(join(claude, '.claude.json'), JSON.stringify({ numStartups: 3, mcpServers: servers }))
  if (claudeServers) setClaude(claudeServers)
  if (agyServers) writeFileSync(file, JSON.stringify({ mcpServers: agyServers }))
  return { claude, config, file, ledger, setClaude, copy: (from: string | null = claude) => copyClaudeMcpServers(config, from), servers: () => read(file).mcpServers }
}
const LINEAR = { type: 'http', url: 'https://mcp.linear.app/mcp' }
const HYDRA = { command: '/bin/bun', args: ['/x/codex-mcp-server.ts'] }

test('each Claude user-scope server is copied into agy\'s MCP config in agy\'s shape and recorded; agy\'s own entries are kept', () => {
  const h = mcpHome({
    linear: LINEAR,
    api: { type: 'http', url: 'https://api.example/mcp', headers: { 'X-Team': 'a' } },
    fs: { type: 'stdio', command: 'npx', args: ['-y', 'fs'], env: { ROOT: '/w' } },
    bare: { command: 'tool' },
    legacy: { type: 'sse', url: 'https://old.example/sse' },
    nourl: { type: 'http' },
    badurl: { type: 'http', url: 5 },
    emptyurl: { type: 'http', url: '' },
    nocommand: { type: 'stdio', args: ['x'] },
    emptycommand: { command: '' },
    badcommand: { command: 5 },
    nulls: { type: 'stdio', command: 'n', args: null, env: null },
    nullheaders: { type: 'http', url: 'https://n.example/mcp', headers: null },
    stringargs: { command: 'x', args: 'oops' },
    objectargs: { command: 'x', args: { a: 1 } },
    stringenv: { command: 'x', env: 'oops' },
    arrayenv: { command: 'x', env: ['A=1'] },
    stringheaders: { type: 'http', url: 'https://s.example/mcp', headers: 'oops' },
    arrayheaders: { type: 'http', url: 'https://s.example/mcp', headers: ['X: 1'] },
    numberargs: { command: 'x', args: [1] },
    numberenv: { command: 'x', env: { A: 1 } },
    numberheaders: { type: 'http', url: 'https://s.example/mcp', headers: { X: 1 } },
  }, { hydra: HYDRA })
  h.copy()
  const want = {
    linear: { url: 'https://mcp.linear.app/mcp' },
    api: { url: 'https://api.example/mcp', headers: { 'X-Team': 'a' } },
    fs: { command: 'npx', args: ['-y', 'fs'], env: { ROOT: '/w' } },
    bare: { command: 'tool' },
    nulls: { command: 'n' },
    nullheaders: { url: 'https://n.example/mcp' },
  }
  expect(h.servers()).toEqual({ hydra: HYDRA, ...want })
  expect(read(h.ledger)).toEqual(want)
  for (const f of [h.file, h.ledger]) expect(statSync(f).mode & 0o077).toBe(0)
})

test('a server the operator already has under that name is left alone and not recorded', () => {
  const h = mcpHome({ linear: LINEAR }, { linear: { url: 'https://mine.example/mcp' } })
  h.copy()
  expect(h.servers().linear).toEqual({ url: 'https://mine.example/mcp' })
  expect(existsSync(h.ledger)).toBe(false)
})

test('an entry that is already exactly the copy is recorded as hydra\'s, so it follows Claude from then on', () => {
  const h = mcpHome({ linear: LINEAR }, { linear: { url: 'https://mcp.linear.app/mcp' } })
  h.copy()
  expect(read(h.ledger)).toEqual({ linear: { url: 'https://mcp.linear.app/mcp' } })
  h.setClaude({ linear: { type: 'http', url: 'https://mcp.linear.app/v2' } })
  h.copy()
  expect(h.servers().linear).toEqual({ url: 'https://mcp.linear.app/v2' })
})

test('hydra\'s copy follows Claude: changed, it is updated; dropped from Claude, it is removed', () => {
  const h = mcpHome({ linear: LINEAR, notion: { type: 'http', url: 'https://mcp.notion.com/mcp' } })
  h.copy()
  h.setClaude({ linear: { type: 'http', url: 'https://mcp.linear.app/v2' } })
  expect(logged(() => h.copy())).toBe("daemon: agy: copied Claude's MCP server linear\ndaemon: agy: removed its copy of Claude's MCP server notion\n")
  expect(h.servers()).toEqual({ linear: { url: 'https://mcp.linear.app/v2' } })
  expect(read(h.ledger)).toEqual({ linear: { url: 'https://mcp.linear.app/v2' } })
})

test('a copy the operator changed in agy (agy mcp disable) becomes theirs: never overwritten or removed, and dropped from the ledger', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  writeFileSync(h.file, JSON.stringify({ mcpServers: { linear: { url: 'https://mcp.linear.app/mcp', disabled: true } } }))
  h.setClaude({ linear: { type: 'http', url: 'https://mcp.linear.app/v2' } })
  h.copy()
  expect(h.servers().linear).toEqual({ url: 'https://mcp.linear.app/mcp', disabled: true })
  expect(read(h.ledger)).toEqual({})
  h.copy(null)
  expect(h.servers().linear).toEqual({ url: 'https://mcp.linear.app/mcp', disabled: true })
})

test('switched off, hydra removes only the copies that are still its own', () => {
  const h = mcpHome({ linear: LINEAR, notion: { type: 'http', url: 'https://mcp.notion.com/mcp' } }, { hydra: HYDRA })
  h.copy()
  const edited = { ...read(h.file) }
  edited.mcpServers.notion = { url: 'https://mine.example/mcp' }
  writeFileSync(h.file, JSON.stringify(edited))
  h.copy(null)
  expect(h.servers()).toEqual({ hydra: HYDRA, notion: { url: 'https://mine.example/mcp' } })
  expect(read(h.ledger)).toEqual({})
})

test('switched off with no ledger, nothing is written', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy(null)
  expect(existsSync(h.file)).toBe(false)
  expect(existsSync(h.ledger)).toBe(false)
})

test('a second run with nothing changed writes and logs nothing', () => {
  const h = mcpHome({ linear: LINEAR }, { hydra: HYDRA })
  expect(logged(() => h.copy())).toContain('linear')
  const before = [readFileSync(h.file, 'utf8'), readFileSync(h.ledger, 'utf8')]
  expect(logged(() => h.copy())).toBe('')
  expect([readFileSync(h.file, 'utf8'), readFileSync(h.ledger, 'utf8')]).toEqual(before)
})

test('a Claude config that is not JSON is logged and changes nothing, so hydra\'s copies are not removed', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  writeFileSync(join(h.claude, '.claude.json'), '{ no')
  expect(logged(() => h.copy())).toContain('.claude.json')
  expect(h.servers()).toEqual({ linear: { url: 'https://mcp.linear.app/mcp' } })
})

test('a ledger or an agy mcpServers that is not a map of servers is logged and nothing is written', () => {
  const h = mcpHome({ linear: LINEAR }, { hydra: HYDRA })
  writeFileSync(h.ledger, '["linear"]')
  expect(logged(() => h.copy())).toContain('hydra-mcp-servers.json')
  expect(h.servers()).toEqual({ hydra: HYDRA })
  rmSync(h.ledger)
  writeFileSync(h.file, JSON.stringify({ mcpServers: { hydra: 'x' } }))
  expect(logged(() => h.copy())).toContain('mcp_config.json')
  expect(read(h.file)).toEqual({ mcpServers: { hydra: 'x' } })
  expect(existsSync(h.ledger)).toBe(false)
})

test('a missing Claude config is logged and changes nothing, so hydra\'s copies are not removed', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  rmSync(join(h.claude, '.claude.json'))
  expect(logged(() => h.copy())).toContain('.claude.json')
  expect(h.servers()).toEqual({ linear: { url: 'https://mcp.linear.app/mcp' } })
  expect(read(h.ledger)).toEqual({ linear: { url: 'https://mcp.linear.app/mcp' } })
})

test('a copy agy rewrote with its keys sorted (agy mcp disable then enable) is still hydra\'s: it follows Claude and goes when switched off', () => {
  const h = mcpHome({ api: { type: 'http', url: 'https://api.example/mcp', headers: { 'X-Team': 'a', Auth: 'b' } }, fs: { command: 'npx', args: ['fs'], env: { T: '1', A: '2' } } })
  h.copy()
  writeFileSync(h.file, JSON.stringify({ mcpServers: { api: { headers: { Auth: 'b', 'X-Team': 'a' }, url: 'https://api.example/mcp' }, fs: { args: ['fs'], command: 'npx', env: { A: '2', T: '1' } } } }))
  expect(logged(() => h.copy())).toBe('')
  expect(Object.keys(read(h.ledger))).toEqual(['api', 'fs'])
  h.copy(null)
  expect(h.servers()).toEqual({})
})

test('a launch with nothing to copy makes an mcp_config.json holding hydra\'s copies readable only by the operator again', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  for (const mode of [0o640, 0o604]) {
    chmodSync(h.file, mode)
    expect(logged(() => h.copy())).toContain('readable only by you')
    expect(statSync(h.file).mode & 0o777).toBe(0o600)
  }
})

test('switched off, the operator\'s own mcp_config.json keeps its mode', () => {
  const h = mcpHome(undefined, { mine: { url: 'https://mine.example/mcp' } })
  chmodSync(h.file, 0o644)
  h.copy(null)
  expect(statSync(h.file).mode & 0o777).toBe(0o644)
})

test('a copy that passes to the operator is logged', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  writeFileSync(h.file, JSON.stringify({ mcpServers: { linear: { url: 'https://mcp.linear.app/mcp', disabled: true } } }))
  chmodSync(h.file, 0o644)
  expect(logged(() => h.copy())).toContain('left Claude\'s MCP server linear to you')
  expect(statSync(h.file).mode & 0o077).toBe(0)
})

test('with the switch on, mcp_config.json is made readable only by the operator even when Claude\'s config cannot be read', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  rmSync(join(h.claude, '.claude.json'))
  chmodSync(h.file, 0o644)
  logged(() => h.copy())
  expect(statSync(h.file).mode & 0o777).toBe(0o600)
})

test('a copy the operator deleted from agy\'s config comes back at the next launch, like a deleted link', () => {
  const h = mcpHome({ linear: LINEAR })
  h.copy()
  writeFileSync(h.file, JSON.stringify({ mcpServers: {} }))
  h.copy()
  expect(h.servers()).toEqual({ linear: { url: 'https://mcp.linear.app/mcp' } })
  expect(read(h.ledger)).toEqual({ linear: { url: 'https://mcp.linear.app/mcp' } })
})

test('a copy in the shape claude mcp add writes survives agy dropping its empty args, env and headers', () => {
  const h = mcpHome({ demo: { type: 'stdio', command: 'npx', args: ['-y', 's'], env: {} }, bare: { type: 'stdio', command: 'tool', args: [], env: {} }, web: { type: 'http', url: 'https://w.example/mcp', headers: {} } })
  h.copy()
  writeFileSync(h.file, JSON.stringify({ mcpServers: { bare: { command: 'tool' }, demo: { args: ['-y', 's'], command: 'npx' }, web: { url: 'https://w.example/mcp' } } }))
  expect(logged(() => h.copy())).toBe('')
  expect(Object.keys(read(h.ledger)).sort()).toEqual(['bare', 'demo', 'web'])
  h.copy(null)
  expect(h.servers()).toEqual({})
})
