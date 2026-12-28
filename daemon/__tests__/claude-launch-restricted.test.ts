// The Claude launch command for a restricted specialist (restricted = true), on each shape, and the files it generates.
// The non-restricted shapes are pinned in claude-launch-argv.golden.test.ts and must not move.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ClaudeEngine, restrictedConfig } from '../../engines/claude-engine.js'
import { STATE_DIR, CLAUDE_CONFIG, SOCK_PATH } from '../../infra/config.js'
import { PolicyRefusal, type RestrictedPolicy } from '../../shared/launch-policy.js'
import { policyIdFor, RESTRICTED_PREAMBLE } from '../../app/restricted.js'
import { RESTRICTED_MODS } from '../../engines/claude-names.js'
import { removeRestrictedFiles, restrictedDir, serverTmpDir, serverTmpRoot } from '../../infra/restricted-files.js'
import { SANDBOX_EXEC, sandboxProfile } from '../../config/server-sandbox.js'
import { _setHydraConfigForTesting, _setLoadEnvForTesting } from '../../infra/hydra-config.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { sandboxInputs } from '../../engines/claude-engine.js'
import { configInput, macLike, rootsOf, withoutSandbox } from './sandbox-host.js'
import { _resetSourcedEnvNamesForTesting } from '../../shared/env-parse.js'
import { sourceEnvFiles } from '../../infra/env-files.js'
import { maskTmuxPath, withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { claudeBuiltins } from '../../engines/write-confinement.js'
import { CLAUDE_OWN_SERVERS_OFF } from '../../infra/plugin-manifest.js'

process.stderr.write = (() => true) as any

const servers = [{ name: 'datadog', command: '/usr/local/bin/datadog-mcp', tokenEnv: ['DD_API_KEY'], tools: ['search_logs', 'get_monitor'] }]
const policy: RestrictedPolicy = {
  specialist: 'ops', restricted: true, workdir: '/work/ops', tools: ['Read', 'Grep', 'Glob'], servers,
  id: policyIdFor('/work/ops', ['Read', 'Grep', 'Glob'], servers),
}
const base = { sessionId: '11111111-1111-4111-8111-111111111111', tmuxName: 'sc-t', cwd: '/work/ops', originalCwd: '/work/ops', model: 'claude-opus-4-1', prompt: "it's a prompt", sessionType: 'thread_owner' as const, policy }

let fake: FakeTmux
const saved: Record<string, string | undefined> = {}
const realList = claudeBuiltins.list
beforeEach(() => {
  // Claude Code's built-in list as a launch reads it, fixed here: the real `claude` is never run, and its version does not change the result.
  claudeBuiltins.list = () => ['cc-plugin-easel@builtin', 'cc-plugin-telemetry@builtin', 'cc-plugin-new-tools@builtin']
  rmSync(restrictedDir(), { recursive: true, force: true })
  rmSync(serverTmpRoot(), { recursive: true, force: true })
  fake = withFakeTmux()
  _setLoadEnvForTesting(macLike())
  for (const k of ['DD_API_KEY', 'GITHUB_TOKEN', 'DISCORD_BOT_TOKEN']) saved[k] = process.env[k]
  process.env.DD_API_KEY = 'dd-secret'; process.env.GITHUB_TOKEN = 'gh-secret'
  mkdirSync(join(STATE_DIR, 'mods', 'hydra'), { recursive: true }); writeFileSync(join(STATE_DIR, 'mods', 'hydra', 'plugin.json'), '{}')
  mkdirSync(join(STATE_DIR, 'mods', 'personal'), { recursive: true }); writeFileSync(join(STATE_DIR, 'mods', 'personal', 'plugin.json'), '{}')
})
afterEach(() => {
  claudeBuiltins.list = realList
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  fake.restore()
  _setLoadEnvForTesting(undefined)
})

const mask = (s: string) => s
  .replaceAll(STATE_DIR, '<state>').replaceAll(CLAUDE_CONFIG, '<claude-config>').replaceAll(SOCK_PATH, '<sock>')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
async function launch(extra: Record<string, unknown> = {}): Promise<string> {
  await new ClaudeEngine({} as any).launch({ ...base, ...extra } as any)
  const call = fake.calls().findLast(c => c.startsWith('new-session'))
  if (!call) throw new Error('no new-session call')
  return mask(maskTmuxPath(call))
}

describe('argv', () => {
  test('fresh, resume and fork are pinned byte for byte', async () => {
    expect(await launch()).toMatchSnapshot('fresh')
    expect(await launch({ continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } })).toMatchSnapshot('resume')
    expect(await launch({ continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } })).toMatchSnapshot('fork')
  })

  test('the prompt comes before every variadic flag, and the confinement flags follow the channel', async () => {
    const cmd = await launch()
    const claude = cmd.slice(cmd.indexOf('claude --session-id'))
    expect(claude).toContain(`--model 'claude-opus-4-1' "$_hydra_prompt" --channels 'plugin:discord@claude-plugins-official' --restricted --tools 'Read,Grep,Glob' --settings `)
    expect(claude.indexOf('"$_hydra_prompt"')).toBeLessThan(claude.indexOf('--channels'))
    expect(claude).toMatch(/--mcp-config '[^']+' --permission-mode dontAsk --disallowedTools 'CronCreate,ScheduleWakeup' --debug-file /)
  })

  test('the kickoff reaches the pane as given, on a fresh start and on a fork (the preamble is the app\'s: app/session-lifecycle.ts), and a resume has none', async () => {
    for (const extra of [{}, { continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } }]) {
      const cmd = await launch(extra)
      expect(cmd).not.toContain("it's a prompt")   // the kickoff is in the prompt file, not on the command line
      expect(readFileSync(join(STATE_DIR, 'spawn-prompts', `sc-t-${base.sessionId}.prompt`), 'utf8')).toBe("it's a prompt")
    }
  })

  test('there is no --dangerously-skip-permissions on any shape', async () => {
    for (const extra of [{}, { continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } }, { continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } }]) {
      expect(await launch(extra)).not.toContain('--dangerously-skip-permissions')
    }
  })

  test('the tools come from the policy, not from the launch input', async () => {
    const cmd = await launch({ tools: ['Bash', 'Edit'] })
    expect(cmd).toContain("--tools 'Read,Grep,Glob'")
    expect(cmd).not.toContain('Bash')
  })

  test('the environment: claude.ai connectors off, and the hydra mod alone on CLAUDE_CODE_PLUGIN_DIRS', async () => {
    const cmd = await launch()
    expect(cmd).toContain(`export ENABLE_CLAUDEAI_MCP_SERVERS='false'`.replace("'false'", 'false'))
    expect(cmd).toContain('export CLAUDE_CODE_DISABLE_ARTIFACT=1')
    expect(cmd).toContain("export CLAUDE_CODE_PLUGIN_DIRS='<state>/mods/hydra' ")
    expect(cmd).not.toContain('personal')
    expect(cmd).toContain("export HYDRA_SESSION_TYPE='thread_owner'")   // a restricted specialist is an owner; HYDRA_RESTRICTED says the rest
    expect(cmd).toContain('export HYDRA_RESTRICTED=1')
    expect([...RESTRICTED_MODS]).toEqual(['hydra'])
  })

  test('only the allowlisted part of the state .env survives in the session: every other name it sets is unset, first, on every shape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'restricted-env-'))
    writeFileSync(join(dir, '.env'), 'FAKE_SERVER_KEY=1\nFAKE_OTHER_KEY=2\nHYDRA_MODEL=m\nCHAT_PLATFORM=discord\nCLAUDE_CONFIG_DIR=/c\n')
    const keep = { k: process.env.FAKE_SERVER_KEY, o: process.env.FAKE_OTHER_KEY }
    try {
      sourceEnvFiles([join(dir, '.env')])
      for (const extra of [{}, { continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } }, { continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } }]) {
        const cmd = await launch(extra)
        expect(cmd).toContain('unset FAKE_OTHER_KEY FAKE_SERVER_KEY && ')
        expect(cmd.indexOf('unset FAKE_OTHER_KEY')).toBeLessThan(cmd.indexOf('export HYDRA_SESSION_ID'))
        expect(cmd).not.toMatch(/unset [^&]*(HYDRA_MODEL|CHAT_PLATFORM|CLAUDE_CONFIG_DIR)/)
      }
      // Any other launch keeps the whole .env but its tokens.
      expect(await launch({ policy: undefined, sessionType: 'thread_owner' })).not.toContain('FAKE_SERVER_KEY')
    } finally {
      for (const [n, v] of [['FAKE_SERVER_KEY', keep.k], ['FAKE_OTHER_KEY', keep.o]] as const) { if (v === undefined) delete process.env[n]; else process.env[n] = v }
      _resetSourcedEnvNamesForTesting()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('each listed server gets its own token_env value and no other server\'s', () => {
    const two = [
      { name: 'datadog', command: '/usr/local/bin/datadog-mcp', tokenEnv: ['DD_API_KEY'], tools: ['search_logs'] },
      { name: 'github', command: '/usr/local/bin/gh-mcp', tokenEnv: ['GH_PAT'], tools: ['get_pr'] },
    ]
    const { mcp } = restrictedConfig(configInput({ policy: { ...policy, servers: two }, env: {}, held: { DD_API_KEY: 'fake-dd', GH_PAT: 'fake-gh', DISCORD_BOT_TOKEN: 'fake-bot' } }, macLike())) as any
    expect(mcp.mcpServers.datadog.env.DD_API_KEY).toBe('fake-dd')
    expect(mcp.mcpServers.github.env.GH_PAT).toBe('fake-gh')
    expect(JSON.stringify(mcp.mcpServers.datadog.env)).not.toContain('fake-gh')
    expect(JSON.stringify(mcp.mcpServers.github.env)).not.toContain('fake-dd')
    expect(JSON.stringify(mcp)).not.toContain('fake-bot')
  })

  test('every other shape of launch still loads every mod and leaves the connectors on', async () => {
    const cmd = await launch({ policy: undefined, sessionType: 'thread_owner' })
    expect(cmd).not.toContain('hold no authority')
    expect(cmd).not.toContain(RESTRICTED_PREAMBLE)
    expect(cmd).toContain('personal')
    expect(cmd).not.toContain('ENABLE_CLAUDEAI_MCP_SERVERS')
    expect(cmd).not.toContain('CLAUDE_CODE_DISABLE_ARTIFACT')
    expect(cmd).toContain('--dangerously-skip-permissions')
  })
})

describe("in launch(), the folder, the flags and the env come from the launch policy, whatever the caller passed", () => {
  const claudeCd = (cmd: string) => /&& cd '([^']*)' &&/.exec(cmd)?.[1]
  test("it starts in the policy's workdir whatever cwd and originalCwd the caller passed (the operator's spawn dir, a worktree)", async () => {
    for (const extra of [{ cwd: '/operator/spawn', originalCwd: '/operator/spawn' }, { cwd: '/wt/x', originalCwd: '/operator/spawn', worktreePath: '/wt/x', forkFromOriginalCwd: true }, { cwd: '', originalCwd: '' }]) {
      expect(claudeCd(await launch(extra))).toBe('/work/ops')
    }
    // A fork that asked for a worktree starts where the caller's spawn dir is: for a restricted session that is its workdir too.
    expect(claudeCd(await launch({ cwd: '/wt/x', originalCwd: '/operator/spawn', worktreePath: '/wt/x', forkFromOriginalCwd: true, continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } }))).toBe('/work/ops')
    expect(claudeCd(await launch({ cwd: '/operator/spawn', originalCwd: '/operator/spawn', continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } }))).toBe('/work/ops')
    expect(claudeCd(await launch({ cwd: '/operator/spawn', originalCwd: '/operator/spawn', continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } }))).toBe('/work/ops')
  })
  test('with no policy, the caller\'s cwd rules, as it always has', async () => {
    expect(claudeCd(await launch({ policy: undefined, sessionType: 'thread_owner', cwd: '/elsewhere', originalCwd: '/elsewhere' }))).toBe('/elsewhere')
    expect(claudeCd(await launch({ policy: { specialist: 'desk', restricted: false, id: 'operator' }, sessionType: 'thread_owner', cwd: '/elsewhere', originalCwd: '/elsewhere' }))).toBe('/elsewhere')
  })
  test('an operator policy launches byte for byte as no policy does', async () => {
    const plain = await launch({ policy: undefined, sessionType: 'thread_owner' })
    expect(await launch({ policy: { specialist: 'desk', restricted: false, id: 'operator' }, sessionType: 'thread_owner' })).toBe(plain)
  })
})

describe('generated settings and mcp-config', () => {
  const files = () => readdirSync(join(STATE_DIR, 'restricted')).sort()
  const read = (name: string) => JSON.parse(readFileSync(join(STATE_DIR, 'restricted', name), 'utf8'))

  test('the settings enable the bridge plugin, turn off the built-ins that serve tools, and allow exactly the bridge and the listed server tools', async () => {
    await launch()
    expect(read('sc-t-11111111-1111-4111-8111-111111111111.settings.json')).toEqual({
      enabledPlugins: { 'discord@claude-plugins-official': true, 'cc-plugin-easel@builtin': false, 'cc-plugin-new-tools@builtin': false },
      disableClaudeAiConnectors: true,   // the claude.ai connectors and the artifacts server: each off in the file as well as in the environment, so a rename of one switch does not bring it back
      enableArtifact: false,
      permissions: { allow: ['mcp__plugin_discord_discord__*', 'mcp__datadog__search_logs', 'mcp__datadog__get_monitor'] },
    })
  })

  test('every server in CLAUDE_OWN_SERVERS_OFF is off by both switches: its export in the launch and its key in the settings file', async () => {
    const cmd = await launch()
    const file = read('sc-t-11111111-1111-4111-8111-111111111111.settings.json') as Record<string, unknown>
    expect(CLAUDE_OWN_SERVERS_OFF.length).toBeGreaterThan(1)
    for (const { env: [name, value], setting: [key, off] } of CLAUDE_OWN_SERVERS_OFF) {
      expect(cmd).toContain(`export ${name}=${value}`)
      expect(file[key]).toBe(off)
    }
  })

  test('the mcp-config lists the listed servers, each with the token_env variables and its own cache and temp folder, nothing else of the environment', async () => {
    await launch()
    const mcp = read('sc-t-11111111-1111-4111-8111-111111111111.mcp.json')
    const env = macLike()
    const roots = rootsOf(env)
    const tmp = serverTmpDir('sc-t', base.sessionId, 'datadog')
    expect(mcp).toEqual({ mcpServers: { datadog: { type: 'stdio', command: SANDBOX_EXEC, args: ['-p', sandboxProfile(env, roots, { root: serverTmpRoot(), dir: tmp }), '/usr/local/bin/datadog-mcp'], env: { DD_API_KEY: 'dd-secret', npm_config_cache: join(tmp, 'npm-cache'), TMPDIR: tmp } } } })
    expect(JSON.stringify(mcp)).not.toContain('gh-secret')
  })

  test('each listed server runs under sandbox-exec with the one profile, built from the private roots including the operator\'s, and the pinned command is the last argument, unchanged', () => {
    const two = [...servers, { name: 'other', command: '/opt/other-mcp', tokenEnv: [], tools: ['x'] }]
    const { mcp } = restrictedConfig(configInput({ policy: { ...policy, servers: two }, held: { DD_API_KEY: 'k' } }, macLike(), ['/home/op/Notes'])) as any
    expect(mcp.mcpServers.datadog.command).toBe(SANDBOX_EXEC)
    expect(mcp.mcpServers.other.args.slice(0, 1)).toEqual(['-p'])
    expect(mcp.mcpServers.other.args.at(-1)).toBe('/opt/other-mcp')
    expect(mcp.mcpServers.datadog.args[1]).toContain('/home/op/Notes')
    // Each server may write in its own folder only: its profile names that one and not the other's.
    expect(mcp.mcpServers.datadog.args[1]).toContain('(subpath "/srv/tmp/datadog")')
    expect(mcp.mcpServers.datadog.args[1]).not.toContain('/srv/tmp/other')
    expect(mcp.mcpServers.other.args[1]).toContain('(subpath "/srv/tmp/other")')
    expect(mcp.mcpServers.other.env).toEqual({ npm_config_cache: '/srv/tmp/other/npm-cache', TMPDIR: '/srv/tmp/other' })
  })

  test('without sandbox-exec, a policy that lists servers is refused before any file is written, with the cause, the three fixes and what to run after fixing', async () => {
    expect(() => restrictedConfig(configInput({ policy, held: { DD_API_KEY: 'k' } }, withoutSandbox()))).toThrow(PolicyRefusal)
    _setLoadEnvForTesting(withoutSandbox())
    await expect(launch()).rejects.toThrow(/specialist ops: a listed \[mcp_servers\.\*\] server runs under \/usr\/bin\/sandbox-exec \(macOS only\), which blocks its connects to the daemon's socket and its reads of the listed credential folders\. This machine does not have it\. Remove the servers from the specialist's mcp_servers, set restricted = false, or run hydra on a Mac\. No session starts until that is fixed; after you fix it, Run `hydra kill sc-t`/s)
    expect(fake.calls().filter(c => c.startsWith('new-session'))).toHaveLength(0)
    expect(existsSync(restrictedDir()) ? files() : []).toEqual([])
  })

  test('a private root the profile cannot hold (a newline) is a refusal that names it, not a crash', () => {
    const bad = configInput({ policy, held: { DD_API_KEY: 'k' }, roots: [{ label: 'x', path: '/home/op/a\nb' }] })
    expect(() => restrictedConfig(bad)).toThrow(/control character.*after you fix it/s)
    expect(() => restrictedConfig(bad)).toThrow(PolicyRefusal)
  })

  test('the temp path (from $TMPDIR) with a control character is a refusal too, not a plain Error', () => {
    const input = configInput({ policy, held: { DD_API_KEY: 'k' }, tmp: () => '/var/folders/a\nb/hydra-restricted/x' })
    expect(() => restrictedConfig(input)).toThrow(PolicyRefusal)
    expect(() => restrictedConfig(input)).toThrow(/control character.*after you fix it/s)
  })

  test('a policy that lists no servers needs no sandbox-exec', () => {
    expect((restrictedConfig(configInput({ policy: { ...policy, servers: [] } }, withoutSandbox())).mcp as any).mcpServers).toEqual({})
  })

  test('each listed server gets its own temp folder (0700), made before the profile names it, replaced by the next launch of the name and removed with the session', async () => {
    await launch()
    const dd = serverTmpDir('sc-t', base.sessionId, 'datadog')
    expect(statSync(dd).mode & 0o777).toBe(0o700)
    writeFileSync(join(dd, 'leftover'), 'x')
    await launch({ sessionId: '22222222-2222-4222-8222-222222222222' })
    expect(existsSync(dd)).toBe(false)   // a previous run of the name leaves nothing for the next
    expect(existsSync(serverTmpDir('sc-t', '22222222-2222-4222-8222-222222222222', 'datadog'))).toBe(true)
    removeRestrictedFiles({ tmuxName: 'sc-t', sessionId: '22222222-2222-4222-8222-222222222222' }, true)
    expect(existsSync(serverTmpDir('sc-t', '22222222-2222-4222-8222-222222222222', 'datadog'))).toBe(false)
  })

  test('the operator\'s off_limits reach the profile through the production wiring (sandboxInputs, then launch), not a test helper', async () => {
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, offLimits: ['/home/op/Notes'] })
    try {
      expect(sandboxInputs().roots.map(r => r.path)).toContain('/home/op/Notes')
      await launch()
      const mcp = read('sc-t-11111111-1111-4111-8111-111111111111.mcp.json')
      expect(mcp.mcpServers.datadog.args[1]).toContain('(subpath "/home/op/Notes")')
    } finally { _setHydraConfigForTesting(undefined) }
  })

  test('a shared temp dir whose hydra-restricted parent is a symlink refuses the launch (a PolicyRefusal), and nothing starts', async () => {
    const saved = process.env.TMPDIR
    const tmpBase = mkdtempSync(join(tmpdir(), 'svlink-'))
    mkdirSync(join(tmpBase, 'elsewhere'))
    symlinkSync(join(tmpBase, 'elsewhere'), join(tmpBase, 'hydra-restricted'))
    process.env.TMPDIR = tmpBase
    try {
      await expect(launch()).rejects.toThrow(PolicyRefusal)
      await expect(launch()).rejects.toThrow(/is not a plain folder.*after you fix it, Run `hydra kill sc-t`/s)
      expect(fake.calls().filter(c => c.startsWith('new-session'))).toHaveLength(0)
    } finally {
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved
      rmSync(tmpBase, { recursive: true, force: true })
    }
  })

  test('a refused launch (no sandbox-exec) leaves no temp folder behind', async () => {
    _setLoadEnvForTesting(withoutSandbox())
    await expect(launch()).rejects.toThrow(PolicyRefusal)
    expect(existsSync(serverTmpDir('sc-t', base.sessionId, 'datadog'))).toBe(false)
  })

  test('both files are 0600 in a 0700 folder, whatever the umask', async () => {
    const before = process.umask(0o000)
    try { await launch() } finally { process.umask(before) }
    for (const f of files()) expect(statSync(join(STATE_DIR, 'restricted', f)).mode & 0o777).toBe(0o600)
    expect(statSync(join(STATE_DIR, 'restricted')).mode & 0o777).toBe(0o700)
  })

  test("each launch writes its own and removes this session name's earlier ones", async () => {
    await launch()
    await launch({ sessionId: '22222222-2222-4222-8222-222222222222' })
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'other', sessionId: '33333333-3333-4333-8333-333333333333' } as any)
    expect(files()).toEqual(['other-33333333-3333-4333-8333-333333333333.mcp.json', 'other-33333333-3333-4333-8333-333333333333.settings.json', 'sc-t-22222222-2222-4222-8222-222222222222.mcp.json', 'sc-t-22222222-2222-4222-8222-222222222222.settings.json'])
  })

  test('a name that is a prefix of another is not the other: launching `ops` leaves `ops-eu` files alone', async () => {
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'ops-eu', sessionId: '11111111-1111-4111-8111-111111111111' } as any)
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'ops-v2', sessionId: '22222222-2222-4222-8222-222222222222' } as any)
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'ops', sessionId: '33333333-3333-4333-8333-333333333333' } as any)
    expect(files()).toEqual(['ops-33333333-3333-4333-8333-333333333333.mcp.json', 'ops-33333333-3333-4333-8333-333333333333.settings.json', 'ops-eu-11111111-1111-4111-8111-111111111111.mcp.json', 'ops-eu-11111111-1111-4111-8111-111111111111.settings.json', 'ops-v2-22222222-2222-4222-8222-222222222222.mcp.json', 'ops-v2-22222222-2222-4222-8222-222222222222.settings.json'])
    // Launching `ops` again replaces its own earlier pair and still leaves the others.
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'ops', sessionId: '44444444-4444-4444-8444-444444444444' } as any)
    expect(files().filter(f => f.startsWith('ops-eu-') || f.startsWith('ops-v2-'))).toHaveLength(4)
    expect(files().filter(f => f.includes('33333333-3333-4333-8333-333333333333'))).toEqual([])
  })

  test("removeRestrictedFiles removes exactly one session's pair", async () => {
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'ops', sessionId: '11111111-1111-4111-8111-111111111111' } as any)
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'ops-eu', sessionId: '22222222-2222-4222-8222-222222222222' } as any)
    removeRestrictedFiles({ tmuxName: 'ops', sessionId: '11111111-1111-4111-8111-111111111111' })
    expect(files()).toEqual(['ops-eu-22222222-2222-4222-8222-222222222222.mcp.json', 'ops-eu-22222222-2222-4222-8222-222222222222.settings.json'])
    removeRestrictedFiles({ tmuxName: 'ops', sessionId: '11111111-1111-4111-8111-111111111111' })   // already gone: quiet
  })

  test('a launch that fails after the files were written (tmux refuses the session) leaves none behind', async () => {
    fake.fail('new-session', 'no server')
    await expect(launch()).rejects.toThrow(/failed to spawn tmux session/)
    expect(existsSync(restrictedDir()) ? readdirSync(restrictedDir()) : []).toEqual([])
  })

  test('a launch that fails before the files exist leaves none either, and a failed one does not take an earlier running session\'s', async () => {
    await new ClaudeEngine({} as any).launch({ ...base, tmuxName: 'other', sessionId: '99999999-9999-4999-8999-999999999999' } as any)
    fake.fail('new-session')
    await expect(launch()).rejects.toThrow()
    expect(readdirSync(restrictedDir()).sort()).toEqual(['other-99999999-9999-4999-8999-999999999999.mcp.json', 'other-99999999-9999-4999-8999-999999999999.settings.json'])
  })

  test('removeRestrictedFiles is a no-op in a process that does not own the state dir, and removes in one that does (the one policy, for kill and death alike)', async () => {
    await launch()
    removeRestrictedFiles({ tmuxName: 'sc-t', sessionId: base.sessionId }, false)
    expect(readdirSync(restrictedDir())).toHaveLength(2)
    removeRestrictedFiles({ tmuxName: 'sc-t', sessionId: base.sessionId }, true)
    expect(readdirSync(restrictedDir())).toHaveLength(0)
  })

  test('a policy with no servers writes an empty server list and allows only the bridge', () => {
    const { settings, mcp } = restrictedConfig(configInput({ policy: { ...policy, servers: [] } }))
    expect(mcp).toEqual({ mcpServers: {} })
    expect((settings as any).permissions.allow).toEqual(['mcp__plugin_discord_discord__*'])
  })

  test('a token held back from the environment by the scrub is still found where the daemon captured it', () => {
    const { mcp } = restrictedConfig(configInput({ policy, held: { DD_API_KEY: 'captured' } }))
    expect((mcp as any).mcpServers.datadog.env).toEqual({ DD_API_KEY: 'captured', npm_config_cache: '/srv/tmp/datadog/npm-cache', TMPDIR: '/srv/tmp/datadog' })
  })
})
