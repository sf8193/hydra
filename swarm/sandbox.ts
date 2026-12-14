// A persona's sandbox: a temp folder whose `box/` is its whole world (home, Claude config, hydra state, tmux server, gh config),
// the environment that points every tool there, the macOS sandbox-exec profile everything in it runs under, and the teardown
// that stops what ran in it. The env drops every session, chat and GitHub credential variable; shims on PATH stop launchd,
// sudo, browser opens and the operator's installed `hydra`; the profile is what actually walls off the operator's files,
// credentials, sockets, local services, apps and processes (see swarm/README.md for what it does not).
//
// Layout: <root>/ holds the runner's own records (the profile, its pid, the process groups it started), which nothing in the
// sandbox can write; <root>/box/ is the only place the sandbox can write. Teardown trusts the records, never a file in the box.

import { execFileSync } from 'child_process'
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import { basename, dirname, join, resolve, sep } from 'path'

/** The folders of one sandbox. Everything but `root`, `profile` and the records is under `box`. */
export type SandboxPaths = {
  root: string
  box: string         // the only folder the sandbox may write
  home: string        // HOME
  config: string      // CLAUDE_CONFIG_DIR (= ~/.claude inside the sandbox, so hydra's default layout holds)
  state: string       // HYDRA_STATE_DIR (= ~/.claude/channels/local, where `hydra init local` writes)
  hydra: string       // the clone of the branch under test
  work: string        // SPAWN_CWD: the persona's project
  bin: string         // shims, ahead of PATH
  tmux: string        // TMUX_TMPDIR: the sandbox's own tmux server
  gh: string          // GH_CONFIG_DIR: empty, so gh is logged out
  tmp: string         // TMPDIR and CLAUDE_CODE_TMPDIR
  cache: string       // BUN_INSTALL_CACHE_DIR
  profile: string     // the sandbox-exec profile (a record: outside the box)
}

export function sandboxPaths(root: string): SandboxPaths {
  const box = join(root, 'box')
  const home = join(box, 'home')
  const config = join(home, '.claude')
  return {
    root, box, home, config, state: join(config, 'channels', 'local'), hydra: join(home, 'hydra'), work: join(home, 'work'),
    bin: join(box, 'bin'), tmux: join(box, 'tmux'), gh: join(box, 'gh'), tmp: join(box, 'tmp'), cache: join(box, 'bun-cache'),
    profile: join(root, 'sandbox.sb'),
  }
}

/** Where sandboxes live. Short on purpose: a unix socket path (tmux's, the daemon's) must fit in 104 bytes. */
export const SANDBOX_BASE = '/tmp'
const PREFIX = 'hydra-swarm-'
/** Records in the root: the runner that owns the sandbox, and each process group it started there (one pid per line). */
const OWNER_FILE = 'runner.pid'
const GROUPS_FILE = 'groups'

/** A new sandbox root owned by this process, by its resolved path (Seatbelt matches resolved paths). */
export function newSandboxRoot(personaId: string): string {
  const root = realpathSync(mkdtempSync(join(SANDBOX_BASE, `${PREFIX}${personaId}-`)))
  writeFileSync(join(root, OWNER_FILE), String(process.pid))
  return root
}

/** Notes a process group the runner started in the sandbox, so a later runner can stop it if this one dies. */
export const recordGroup = (p: SandboxPaths, pgid: number): void => appendFileSync(join(p.root, GROUPS_FILE), `${pgid}\n`)

// Dropped from the operator's environment by prefix: hydra and Claude session identity (a child would act as the operator's
// session), chat and GitHub tokens, model provider keys, the operator's tmux server, git overrides.
export const STRIPPED_PREFIXES = [
  'HYDRA_', 'CLAUDE', 'DISCORD_', 'SLACK_', 'SLOPBOT_', 'ANTHROPIC_', 'OPENAI_', 'CODEX_', 'GH_', 'GITHUB_', 'TMUX', 'GIT_', 'AUTO_HANDOFF_',
] as const
// ...and by name: ssh-agent (git push over ssh), hydra settings read from the env ahead of the sandbox's .env.
export const STRIPPED_NAMES = [
  'SSH_AUTH_SOCK', 'SPAWN_CWD', 'CHAT_PLATFORM', 'LOCAL_CHAT_PORT', 'BYTE_CWD', 'BYTE_CHANNEL', 'DEFAULT_SESSION_CHANNEL', 'PWD', 'OLDPWD', 'PORT',
] as const

const stripped = (name: string) => (STRIPPED_NAMES as readonly string[]).includes(name) || STRIPPED_PREFIXES.some(p => name.startsWith(p))

/** The folders in the operator's home the sandbox may read: the toolchain (bun through asdf, claude through npm). Nothing else there. */
export const HOME_READABLE = ['.asdf', '.npm-global', '.bun'] as const

/** The localhost ports the sandbox may connect to: its local chat, and one for the persona's own project server. */
export type SandboxPorts = { chat: number; work: number }

/**
 * The environment for everything that runs in the sandbox: the operator's, minus every stripped name, pointed at the sandbox.
 * PATH keeps no folder in the operator's home but the readable toolchain ones. `token` is the Claude sign-in for the persona
 * agent itself; hydra gets the same token from the clone's .env instead.
 */
export function sandboxEnv(base: NodeJS.ProcessEnv, p: SandboxPaths, opts: { ports: SandboxPorts; operatorHome: string; token?: string }): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !stripped(k)) env[k] = v
  const home = resolve(opts.operatorHome)
  const readable = (dir: string) => !under(resolve(dir), home) || HOME_READABLE.some(rel => under(resolve(dir), join(home, rel)))
  Object.assign(env, {
    HOME: p.home,
    PATH: [join(p.home, '.local', 'bin'), p.bin, ...(base.PATH ?? '/usr/bin:/bin').split(':').filter(d => d && readable(d))].join(':'),
    CLAUDE_CONFIG_DIR: p.config,
    HYDRA_STATE_DIR: p.state,
    SPAWN_CWD: p.work,
    CHAT_PLATFORM: 'local',
    LOCAL_CHAT_PORT: String(opts.ports.chat),
    PORT: String(opts.ports.work),
    TMUX_TMPDIR: p.tmux,
    GH_CONFIG_DIR: p.gh,
    GIT_CONFIG_NOSYSTEM: '1',          // the system gitconfig carries the osxkeychain credential helper
    HYDRA_NO_LAUNCHD: '1',             // hydra's own launchd gate (cli/jobs.ts); the launchctl shim covers the rest
    TMPDIR: p.tmp,
    CLAUDE_CODE_TMPDIR: p.tmp,         // Claude's Bash tool otherwise makes /tmp/claude-<uid>/<cwd>, outside the box
    BUN_INSTALL_CACHE_DIR: p.cache,
    // asdf's shims resolve bun from the operator's installs, read-only.
    ASDF_DATA_DIR: base.ASDF_DATA_DIR ?? join(home, '.asdf'),
    // No ssh config, agent or key: the profile already hides ~/.ssh, this holds even where it does not apply.
    GIT_SSH_COMMAND: 'ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -i /dev/null',
  })
  if (opts.token) env.CLAUDE_CODE_OAUTH_TOKEN = opts.token
  return env
}

const under = (path: string, dir: string) => path === dir || path.startsWith(dir + sep)
// Through symlinks, so a link to ~/.claude is seen as ~/.claude; a part not made yet is resolved from its nearest existing parent.
function real(path: string): string {
  const abs = resolve(path)
  try { return realpathSync(abs) } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(real(parent), basename(abs))
  }
}

/** Why this sandbox env must not be used, or undefined. The hard rule: never the operator's HOME, ~/.claude or live state dirs. */
export function sandboxRefusal(env: Record<string, string>, operatorHome: string | undefined): string | undefined {
  if (!operatorHome) return 'HOME is unset, so the operator\'s ~/.claude cannot be told apart from the sandbox\'s'
  const home = real(operatorHome)
  const opClaude = join(home, '.claude')
  if (!env.HOME || real(env.HOME) === home) return 'the sandbox HOME is the operator\'s HOME'
  if (!env.CLAUDE_CONFIG_DIR || under(real(env.CLAUDE_CONFIG_DIR), opClaude)) return `CLAUDE_CONFIG_DIR resolves to the operator's ${opClaude}`
  if (!env.HYDRA_STATE_DIR || under(real(env.HYDRA_STATE_DIR), opClaude)) return `HYDRA_STATE_DIR is under the operator's ${opClaude}`
  return undefined
}

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

const quoted = (path: string) => {
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new Error(`${JSON.stringify(path)} cannot go in a sandbox profile`)
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * The Seatbelt profile for everything run in the sandbox. Allow by default, then take away (the last matching rule wins):
 *   - writes anywhere but the box and the terminal devices;
 *   - reads of anything in the operator's home but HOME_READABLE (and the home folder's own entry, which path lookups stat),
 *     the system keychains, and the token file wherever it is (the token reaches the sandbox by env and the clone's .env);
 *   - the keychain's services; launching apps (`open`, LaunchServices), which run outside the sandbox; the scripting tools
 *     (osascript and the like). Apple Events themselves are NOT stopped: Seatbelt ignores appleevent-send for this process;
 *   - unix sockets outside the box but name lookup (the operator's tmux server and hydra daemons);
 *   - localhost ports but the sandbox's own (SandboxPorts); the outside network stays open, for Claude's API;
 *   - signals to processes outside this sandbox.
 * Proven against the real sandbox-exec in swarm/__tests__/sandbox.test.ts.
 */
export function sandboxProfile(p: SandboxPaths, o: { operatorHome: string; tokenFile?: string; ports: SandboxPorts }): string {
  const home = real(o.operatorHome)
  const box = quoted(real(p.box))
  const sub = (paths: string[]) => paths.map(d => `(subpath ${quoted(d)})`).join(' ')
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${box}) (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/ptmx") (regex #"^/dev/(tty|ttys[0-9]+|fd/)"))`,
    `(deny file-read* ${sub([home])})`,
    `(allow file-read-metadata (literal ${quoted(home)}))`,
    `(allow file-read* ${sub(HOME_READABLE.map(rel => real(join(home, rel))))})`,
    `(deny file-read* file-write* ${sub(['/Library/Keychains', ...(o.tokenFile ? [real(o.tokenFile)] : [])])})`,
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent") (global-name "com.apple.secd"))',
    '(deny lsopen)',
    '(deny appleevent-send)',
    // Seatbelt does not enforce appleevent-send here (a compiled program still reaches Finder): the scripting tools are kept out.
    `(deny process-exec ${['/usr/bin/osascript', '/usr/bin/osacompile', '/usr/bin/shortcuts', '/usr/bin/automator'].map(t => `(literal "${t}")`).join(' ')})`,
    '(deny network-outbound (remote unix-socket))',
    `(allow network-outbound (remote unix-socket (subpath ${box})) (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`,
    '(deny network-outbound (remote ip "localhost:*"))',
    `(allow network-outbound (remote ip "localhost:${o.ports.chat}") (remote ip "localhost:${o.ports.work}"))`,
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    '',
  ].join('\n')
}

/** `cmd` run under the sandbox's profile. */
export const sandboxed = (p: SandboxPaths, cmd: string[]): string[] => [SANDBOX_EXEC, '-f', p.profile, ...cmd]

/** The Claude token from SWARM_CLAUDE_TOKEN_FILE, or why a real run cannot start. Never prints the token. */
export function readToken(path: string | undefined): { token: string } | { error: string } {
  const how = 'create one with `claude setup-token`, save it to a file (chmod 600) and set SWARM_CLAUDE_TOKEN_FILE to its path'
  if (!path) return { error: `SWARM_CLAUDE_TOKEN_FILE is not set: ${how}` }
  let mode: number
  try { mode = statSync(path).mode } catch { return { error: `SWARM_CLAUDE_TOKEN_FILE (${path}) does not exist: ${how}` } }
  if (mode & 0o077) return { error: `${path} is readable by others (mode ${(mode & 0o777).toString(8)}): chmod 600 it` }
  const token = readFileSync(path, 'utf8').trim()
  if (!token || /\s/.test(token)) return { error: `${path} must hold the token alone, on one line` }
  return { token }
}

// Shims ahead of PATH. `hydra` answers as an uninstalled command until `hydra install` puts the clone's on ~/.local/bin
// (the operator's /usr/local/bin/hydra runs the live checkout). launchctl and sudo would change the operator's machine.
const SHIMS: Record<string, string> = {
  hydra: 'echo "zsh: command not found: hydra" >&2; exit 127',
  launchctl: '[ "$1" = list ] && { echo "Could not find service \\"$2\\" in domain for port" >&2; exit 113; }\necho "launchctl: background services are off on this test machine (ignored: launchctl $*)" >&2',
  sudo: 'echo "sudo: not available on this test machine" >&2; exit 1',
  open: 'echo "$*" >> "$HOME/opened-urls.log"; echo "(test machine: no browser; the link is in ~/opened-urls.log)" >&2',
}

/**
 * Makes the box: folders, the profile, shims, git identity, the persona's project (a git repo whose origin is a local bare repo),
 * and the clone of hydra. The runner does this outside the sandbox, so the sandbox never needs to read the operator's repo.
 */
export function makeSandbox(p: SandboxPaths, persona: { id: string; name: string }, env: Record<string, string>, o: { profile: string; repo: string; ref: string }): void {
  for (const d of [p.home, p.config, p.work, p.bin, p.tmux, p.gh, p.tmp, p.cache]) mkdirSync(d, { recursive: true, mode: 0o700 })
  writeFileSync(p.profile, o.profile)
  for (const [name, body] of Object.entries(SHIMS)) {
    writeFileSync(join(p.bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(p.bin, name), 0o755)
  }
  writeFileSync(join(p.home, '.gitconfig'), `[user]\n\tname = ${persona.name}\n\temail = ${persona.id}@swarm.invalid\n[init]\n\tdefaultBranch = main\n`)
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' })
  // A fresh clone of the commit under test, as a new user gets it; no remote, so nothing can push back to the operator's repo.
  git(p.home, 'clone', '--quiet', '--no-checkout', o.repo, p.hydra)
  git(p.hydra, 'checkout', '--quiet', o.ref)
  git(p.hydra, 'remote', 'remove', 'origin')
  const remote = join(p.box, 'team-remote.git')
  git(p.box, 'init', '--quiet', '--bare', remote)
  git(p.work, 'init', '--quiet')
  writeFileSync(join(p.work, 'README.md'), '# todo-api\n\nA tiny todo list API.\n\n- `node server.js` starts it on $PORT\n- TODO: deleting a todo that does not exist returns 500; it should be 404\n')
  writeFileSync(join(p.work, 'server.js'), SAMPLE_SERVER)
  git(p.work, 'add', '.')
  git(p.work, 'commit', '--quiet', '-m', 'todo-api: first version')
  git(p.work, 'remote', 'add', 'origin', remote)
  git(p.work, 'push', '--quiet', '-u', 'origin', 'main')
}

const SAMPLE_SERVER = `const http = require('http')
const todos = new Map()
let next = 1
http.createServer((req, res) => {
  const [, kind, id] = req.url.split('/')
  if (kind !== 'todos') { res.writeHead(404); return res.end() }
  if (req.method === 'GET') { res.end(JSON.stringify([...todos.values()])); return }
  if (req.method === 'POST') {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => { const t = { id: next++, text: JSON.parse(body).text }; todos.set(t.id, t); res.end(JSON.stringify(t)) })
    return
  }
  if (req.method === 'DELETE') {
    if (!todos.delete(Number(id))) throw new Error('no such todo')
    res.end('{}')
  }
}).listen(process.env.PORT || 3000)
`

/** The sandbox's tmux socket: its server holds the daemon, main and every session hydra started there. */
export const tmuxSocket = (p: SandboxPaths): string => join(p.tmux, `tmux-${process.getuid?.() ?? 0}`, 'default')

/**
 * Stops the sandbox's own tmux server, by its socket, only when that is a real socket (not a link a persona planted to another
 * server's) and resolves inside the box. Never the default server.
 */
function killTmuxServer(p: SandboxPaths): void {
  const socket = tmuxSocket(p)
  let st
  try { st = lstatSync(socket) } catch { return } // no server ever started
  if (!st.isSocket() || !under(real(socket), real(p.box))) return
  try { execFileSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore', timeout: 10_000 }) } catch {} // already gone
}

/** The process groups the runner recorded for this sandbox (its own file, outside the box). */
function recordedGroups(p: SandboxPaths): number[] {
  const file = join(p.root, GROUPS_FILE)
  try { if (!lstatSync(file).isFile()) return [] } catch { return [] }
  return readFileSync(file, 'utf8').split('\n').map(Number).filter(n => Number.isInteger(n) && n > 1)
}

/**
 * Stops everything at once, without waiting: SIGKILL to each process group the runner started (`groups`: the live ones it holds),
 * and the sandbox's tmux server. Synchronous, so a second signal cannot cut it short.
 */
export function stopSandbox(p: SandboxPaths, groups: Iterable<number>): void {
  for (const g of groups) try { process.kill(-g, 'SIGKILL') } catch {} // already gone
  killTmuxServer(p)
}

/** Processes whose environment carries the sandbox's HOME: for the log, never for killing (a pid found this way is not proof). */
export function leftovers(p: SandboxPaths): number[] {
  const out = execFileSync('ps', ['-axwwE', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const pids: number[] = []
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s(.*)$/.exec(line)
    if (m && m[2].includes(` HOME=${p.home} `) && Number(m[1]) !== process.pid) pids.push(Number(m[1]))
  }
  return pids
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const recordedPid = (file: string) => {
  try { return lstatSync(file).isFile() ? Number(readFileSync(file, 'utf8').trim()) || undefined : undefined } catch { return undefined }
}
// Whether a recorded group leader is still the process the runner started there, not a reused pid: its environment has the box's HOME.
const leaderRunsIn = (pid: number, p: SandboxPaths) => {
  try { return execFileSync('ps', ['-wwE', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(` HOME=${p.home} `) } catch { return false }
}

/**
 * Sandboxes a runner that has since died left under SANDBOX_BASE: stops the process groups its records name (each leader checked
 * to still be that process) and its tmux server, then deletes the folder. A sandbox whose runner is alive is left alone.
 * Returns the roots it removed.
 */
export function sweepStale(): string[] {
  const removed: string[] = []
  for (const name of readdirSync(SANDBOX_BASE)) {
    if (!name.startsWith(PREFIX)) continue
    const root = join(SANDBOX_BASE, name)
    try { if (!lstatSync(root).isDirectory()) continue } catch { continue }
    const p = sandboxPaths(realpathSync(root))
    const owner = recordedPid(join(p.root, OWNER_FILE))
    if (owner === undefined || alive(owner)) continue // not a runner's, or a live run's
    stopSandbox(p, recordedGroups(p).filter(g => leaderRunsIn(g, p)))
    rmSync(p.root, { recursive: true, force: true })
    removed.push(p.root)
  }
  return removed
}

/** Takes the token out of every file in `dir`. */
export function scrubToken(dir: string, token: string): void {
  for (const f of readdirSync(dir)) {
    const path = join(dir, f)
    if (!lstatSync(path).isFile()) continue
    const text = readFileSync(path, 'utf8')
    if (text.includes(token)) writeFileSync(path, text.replaceAll(token, '<token>'))
  }
}
