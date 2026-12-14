// The persona swarm runner: each persona gets its own sandboxed hydra (swarm/sandbox.ts) and a `claude -p` agent that plays it
// (swarm/persona.ts), and leaves <out>/<persona>/report.json. See swarm/README.md.
//   bun swarm/run.ts --out <dir> [--personas a,b] [--parallel N] [--minutes M] [--model sonnet] [--dry-run] [--keep]
//                    [--repo <path>] [--ref <branch or commit>] [--personas-file <toml>]

import { execFileSync, spawn } from 'child_process'
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer, type AddressInfo } from 'net'
import { join, resolve } from 'path'
import { FINAL_ASK, loadPersonas, parseReport, personaPrompt, type Persona } from './persona.js'
import {
  leftovers, makeSandbox, newSandboxRoot, readToken, recordGroup, sandboxed, sandboxEnv, sandboxPaths, sandboxProfile, sandboxRefusal, scrubToken,
  stopSandbox, sweepStale, type SandboxPaths,
} from './sandbox.js'

const USAGE = 'usage: bun swarm/run.ts --out <dir> [--personas a,b] [--parallel N] [--minutes M] [--model sonnet] [--dry-run] [--keep] [--repo <path>] [--ref <branch or commit>] [--personas-file <toml>]'
const REPO = resolve(import.meta.dir, '..')
/** Time the agent gets to write its report after its time is up, or after a report that did not parse. */
const FINAL_ASK_MINUTES = 4
const SETUP_TIMEOUT_MS = 5 * 60_000

type Opts = {
  out: string; personas: Persona[]; parallel: number; minutes: number; model: string; dryRun: boolean; keep: boolean
  repo: string; ref: string; token?: string
}

function parseArgs(argv: string[]): Opts {
  const flags = new Map<string, string>()
  const bools = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run' || a === '--keep') { bools.add(a); continue }
    if (!a.startsWith('--') || argv[i + 1] === undefined) throw new Error(`bad argument ${a}\n${USAGE}`)
    flags.set(a.slice(2), argv[++i])
  }
  const out = flags.get('out')
  if (!out) throw new Error(`--out is required\n${USAGE}`)
  const all = loadPersonas(flags.get('personas-file') ?? join(import.meta.dir, 'personas.toml'))
  const wanted = flags.get('personas')?.split(',').map(s => s.trim()).filter(Boolean)
  const unknown = wanted?.filter(id => !all.some(p => p.id === id)) ?? []
  if (unknown.length) throw new Error(`unknown persona(s): ${unknown.join(', ')} (have ${all.map(p => p.id).join(', ')})`)
  const int = (k: string, dflt: number) => {
    const n = Number(flags.get(k) ?? dflt)
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${k} must be a whole number of at least 1`)
    return n
  }
  const repo = resolve(flags.get('repo') ?? REPO)
  return {
    out: resolve(out), personas: wanted ? all.filter(p => wanted.includes(p.id)) : all,
    parallel: int('parallel', 1), minutes: int('minutes', 30), model: flags.get('model') ?? 'sonnet',
    dryRun: bools.has('--dry-run'), keep: bools.has('--keep'), repo,
    // The commit checked out now, so a detached checkout works too.
    ref: flags.get('ref') ?? execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  }
}

const freePort = () => new Promise<number>(done => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => done(port)) })
})

/** A sandbox being run, with what its teardown needs: the process groups started in it that may still be alive. */
type Running = { p: SandboxPaths; dir: string; log: (s: string) => void; groups: Set<number> }
const active = new Set<Running>()

/**
 * Starts `cmd` under the sandbox's profile as the leader of its own process group, recorded (in memory and in the root's records)
 * so teardown can kill the group. `exited` resolves with its exit code (null: killed by a signal).
 */
function startInSandbox(r: Running, cmd: string[], o: { cwd: string; env: Record<string, string>; input?: string; stdout: number; stderr: number }) {
  const [file, ...args] = sandboxed(r.p, cmd)
  const child = spawn(file, args, { cwd: o.cwd, env: o.env, detached: true, stdio: [o.input === undefined ? 'ignore' : 'pipe', o.stdout, o.stderr] })
  if (o.input !== undefined) child.stdin!.end(o.input)
  const pid = child.pid!
  r.groups.add(pid)
  recordGroup(r.p, pid)
  const exited = new Promise<number | null>(done => child.on('exit', code => { r.groups.delete(pid); done(code) }))
  return { pid, exited }
}

const killGroup = (pid: number, signal: NodeJS.Signals) => { try { process.kill(-pid, signal) } catch {} } // already gone

/** Runs a command in the sandbox to completion with its output appended to `log`; kills its group at `timeoutMs`. Returns its exit code (null: killed). */
async function run(r: Running, cmd: string[], o: { cwd: string; env: Record<string, string>; log: string; input?: string; timeoutMs: number }): Promise<number | null> {
  appendFileSync(o.log, `\n$ ${cmd.join(' ')}\n`)
  const fd = openSync(o.log, 'a')
  const { pid, exited } = startInSandbox(r, cmd, { cwd: o.cwd, env: o.env, input: o.input, stdout: fd, stderr: fd })
  const timer = setTimeout(() => killGroup(pid, 'SIGKILL'), o.timeoutMs)
  const code = await exited
  clearTimeout(timer)
  closeSync(fd)
  appendFileSync(o.log, `(exit ${code ?? 'killed'})\n`)
  return code
}

/** Runs `claude -p` in the sandbox to completion or until `minutes`, writing its stream to `transcript`. */
async function runAgent(r: Running, args: string[], o: { env: Record<string, string>; transcript: string; minutes: number }) {
  const out = openSync(o.transcript, 'w')
  const err = openSync(`${o.transcript}.stderr`, 'w')
  const { pid, exited } = startInSandbox(r, ['claude', ...args], { cwd: r.p.home, env: o.env, stdout: out, stderr: err })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killGroup(pid, 'SIGTERM')
    setTimeout(() => killGroup(pid, 'SIGKILL'), 10_000)
  }, o.minutes * 60_000)
  await exited
  clearTimeout(timer)
  closeSync(out)
  closeSync(err)
  let sessionId: string | undefined
  let result: { text: string; cost: number } | undefined
  for (const line of readFileSync(o.transcript, 'utf8').split('\n')) {
    let ev: { type?: string; session_id?: string; result?: string; total_cost_usd?: number }
    try { ev = JSON.parse(line) } catch { continue } // a line cut by the kill
    sessionId ??= ev.session_id
    if (ev.type === 'result') result = { text: ev.result ?? '', cost: ev.total_cost_usd ?? 0 }
  }
  return { timedOut, sessionId, result }
}

function acceptBypassScreen(configDir: string): void {
  const path = join(configDir, 'settings.json')
  const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  writeFileSync(path, JSON.stringify({ ...current, skipDangerousModePermissionPrompt: true }, null, 2) + '\n')
}

/**
 * Stops and deletes a sandbox, and takes the token out of its output files. Runs on every way out: done, failed, or a signal.
 * The kills and the scrub happen before the first wait, so a second Ctrl-C cannot skip them.
 */
async function teardown(r: Running, o: Opts): Promise<void> {
  if (!active.delete(r)) return // already torn down (a signal during a normal teardown)
  stopSandbox(r.p, r.groups)
  // The agent's shell holds the token, so a persona printing its env would put it in a transcript.
  if (o.token) scrubToken(r.dir, o.token)
  await Bun.sleep(2000)
  const left = leftovers(r.p)
  r.log(left.length ? `STILL RUNNING (not killed: found only by their environment): ${left.join(' ')}` : "stopped everything it started (no process has the sandbox's HOME)")
  if (!o.keep) rmSync(r.p.root, { recursive: true, force: true })
  r.log(o.keep ? `kept ${r.p.root}` : `deleted ${r.p.root}`)
}

async function runPersona(persona: Persona, o: Opts): Promise<boolean> {
  const dir = join(o.out, persona.id)
  mkdirSync(dir, { recursive: true })
  const runLog = join(dir, 'run.log')
  const log = (s: string) => { appendFileSync(runLog, `${new Date().toISOString()} ${s}\n`); console.log(`[${persona.id}] ${s}`) }
  const operatorHome = process.env.HOME
  const p = sandboxPaths(newSandboxRoot(persona.id))
  const running: Running = { p, dir, log, groups: new Set() }
  active.add(running)
  try {
    const ports = { chat: await freePort(), work: await freePort() }
    const env = sandboxEnv(process.env, p, { ports, operatorHome: operatorHome ?? '' })
    const refusal = sandboxRefusal(env, operatorHome)
    if (refusal) { log(`refused: ${refusal}`); return false }
    makeSandbox(p, persona, env, { profile: sandboxProfile(p, { operatorHome: operatorHome!, tokenFile: process.env.SWARM_CLAUDE_TOKEN_FILE, ports }), repo: o.repo, ref: o.ref })
    copyFileSync(p.profile, join(dir, 'sandbox.sb'))
    log(`sandbox ${p.root} (chat port ${env.LOCAL_CHAT_PORT}); everything in it runs under sandbox-exec (${join(dir, 'sandbox.sb')})`)
    const setupLog = join(dir, 'setup.log')
    const step = async (cmd: string[], cwd: string, input?: string, anyExit = false) => {
      const code = await run(running, cmd, { cwd, env, log: setupLog, input, timeoutMs: SETUP_TIMEOUT_MS })
      if (code !== 0 && !(anyExit && code !== null)) throw new Error(`${cmd.join(' ')} exited ${code ?? 'on timeout'} (see ${setupLog})`)
    }
    await step(['bun', 'install', '--frozen-lockfile', '--no-summary'], p.hydra)
    // Hydra reads the clone's .env as well as the state .env (infra/config.ts), so the token is in place before `hydra init`,
    // which refuses to run over an existing state .env. Hydra hands it to its sessions (docs/claude-token.md).
    if (o.token) writeFileSync(join(p.hydra, '.env'), `HYDRA_FALLBACK_OAUTH_TOKEN=${o.token}\n`, { mode: 0o600 })

    const prompt = personaPrompt(persona, { minutes: o.minutes, hydraDir: p.hydra, workDir: p.work })
    writeFileSync(join(dir, 'prompt.md'), prompt)
    const hydra = ['bun', join(p.hydra, 'cli', 'hydra.ts')]
    // A fresh Claude config knows only the built-in plugin directory, so init's `claude plugin install discord@claude-plugins-official`
    // fails until that marketplace is added (seen 2026-12-13). Piped answers: no to the sudo question (when asked) and to Claude
    // sign-in; the engine questions decline at end of input.
    // init ends with a preflight that fails until the daemon has run once (it relinks the plugin), so its exit is not the test:
    // `hydra up` after it is.
    const setup: Array<{ cmd: string[]; input?: string; anyExit?: boolean }> = persona.setup_done
      ? [
          { cmd: ['claude', 'plugin', 'marketplace', 'add', 'anthropics/claude-plugins-official'] },
          { cmd: [...hydra, 'init', 'local', '--operator', persona.id, '--cwd', p.work], input: 'n\nn\n', anyExit: true },
          { cmd: [...hydra, 'up', 'local'] },
        ]
      : []
    const agentArgs = ['--model', o.model, '--tools', 'Bash', '--allowedTools', 'Bash', '--output-format', 'stream-json', '--verbose']

    if (o.dryRun) {
      const shown = Object.entries(env).filter(([k, v]) => process.env[k] !== v).map(([k, v]) => `${k}=${v}`)
      log(`env (changed from yours): ${shown.join(' ')}${o.token ? ' CLAUDE_CODE_OAUTH_TOKEN=<token>' : ''}`)
      log(`removed from env: ${Object.keys(process.env).filter(k => !(k in env)).join(' ') || '(none)'}`)
      for (const s of setup) log(`would run in ${p.home}: ${sandboxed(p, s.cmd).join(' ')}${s.input ? ` <<< ${JSON.stringify(s.input)}` : ''}`)
      log(`would run in ${p.home} for ${o.minutes} min: ${sandboxed(p, ['claude']).join(' ')} -p "$(cat ${join(dir, 'prompt.md')})" ${agentArgs.join(' ')} > ${join(dir, 'agent.jsonl')}`)
      return true
    }

    for (const s of setup) {
      // Before `up`: an operator who has used hydra has accepted Claude's bypass-permissions screen once. `hydra init` sets only the
      // .claude.json flag, which Claude 2.1.291 no longer reads, so every spawned session stopped on that screen (live run 2026-12-14).
      if (s.cmd.includes('up')) acceptBypassScreen(p.config)
      await step(s.cmd, p.home, s.input, s.anyExit)
    }
    const agentEnv = { ...env, CLAUDE_CODE_OAUTH_TOKEN: o.token! }
    const started = Date.now()
    const transcripts = [join(dir, 'agent.jsonl')]
    log(`persona agent started (${o.model}, ${o.minutes} min)`)
    let a = await runAgent(running, ['-p', prompt, ...agentArgs], { env: agentEnv, transcript: transcripts[0], minutes: o.minutes })
    let cost = a.result?.cost ?? 0
    const want = { goals: persona.goal.length, powerUser: persona.power_user }
    let parsed = a.result ? parseReport(a.result.text, want) : undefined
    if (!parsed?.ok && a.sessionId) {
      log(a.timedOut ? 'time is up: asking for the report' : `no valid report (${parsed && !parsed.ok ? parsed.errors.join('; ') : 'no result'}): asking again`)
      transcripts.push(join(dir, 'agent-final.jsonl'))
      const again = await runAgent(running, ['-p', FINAL_ASK, '--resume', a.sessionId, ...agentArgs], { env: agentEnv, transcript: transcripts[1], minutes: FINAL_ASK_MINUTES })
      cost += again.result?.cost ?? 0
      if (again.result) parsed = parseReport(again.result.text, want)
      a = { ...again, timedOut: a.timedOut || again.timedOut }
    }

    const copied: Record<string, string> = {}
    for (const [name, from] of [['chat.jsonl', join(p.state, 'local-chat.jsonl')], ['daemon.log', join(p.home, 'hydra-local-daemon.log')], ['main.log', join(p.home, 'hydra-local-byte.log')]]) {
      if (existsSync(from)) { copyFileSync(from, join(dir, name)); copied[name.split('.')[0]] = join(dir, name) }
    }
    const meta = {
      persona: persona.id, name: persona.name,
      transcripts: { agent: transcripts, ...copied, setup: setupLog, run: runLog },
      run: { model: o.model, minutes_limit: o.minutes, minutes: Math.round((Date.now() - started) / 6000) / 10, timed_out: a.timedOut, agent_cost_usd: Math.round(cost * 100) / 100, setup_done: persona.setup_done },
    }
    if (parsed?.ok) {
      writeFileSync(join(dir, 'report.json'), JSON.stringify({ persona: meta.persona, name: meta.name, ...parsed.report, transcripts: meta.transcripts, run: meta.run }, null, 2) + '\n')
      log(`report: ${join(dir, 'report.json')} (agent cost $${meta.run.agent_cost_usd})`)
      return true
    }
    writeFileSync(join(dir, 'error.json'), JSON.stringify({ ...meta, errors: parsed && !parsed.ok ? parsed.errors : ['the agent gave no final message'] }, null, 2) + '\n')
    log(`no valid report: ${join(dir, 'error.json')}`)
    return false
  } catch (err) {
    log(`failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  } finally {
    await teardown(running, o)
  }
}

async function main(): Promise<number> {
  const o = parseArgs(process.argv.slice(2))
  if (!o.dryRun) {
    const t = readToken(process.env.SWARM_CLAUDE_TOKEN_FILE)
    if ('error' in t) { console.error(`refusing a real run: ${t.error}. (--dry-run works without it.)`); return 2 }
    o.token = t.token
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, async () => {
      console.error(`${sig}: stopping ${active.size} sandbox(es)`)
      for (const r of [...active]) await teardown(r, o)
      process.exit(130)
    })
  }
  for (const root of sweepStale()) console.log(`removed a sandbox left by a runner that died: ${root}`)
  mkdirSync(o.out, { recursive: true })
  const queue = [...o.personas]
  const results: boolean[] = []
  await Promise.all(Array.from({ length: Math.min(o.parallel, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results.push(await runPersona(next, o))
  }))
  const failed = results.filter(ok => !ok).length
  console.log(`${results.length - failed}/${results.length} persona run(s) ${o.dryRun ? 'built' : 'reported'}; out: ${o.out}`)
  return failed ? 1 : 0
}

if (import.meta.main) {
  main().then(code => process.exit(code), err => { console.error(`error: ${err instanceof Error ? err.message : err}`); process.exit(1) })
}
