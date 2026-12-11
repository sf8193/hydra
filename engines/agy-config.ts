// What hydra keeps in agy's config files: the `hydra` MCP server (the tools reach agy through the stdio server Codex uses, engines/codex-mcp-server.ts) and the
// `hydra` hooks (engines/agy-hook.ts: the conversation id, working or idle). agy reads both only from these files, so they are there for the operator's own agy
// runs too (the hook then records nothing; `/mcp` lists `hydra` as failed, harmless). The entries point at the checkout that launched last: run one hydra daemon per user.
// It also links the operator's Claude skills and CLAUDE.md where agy reads them, and copies their Claude MCP servers into mcp_config.json, keeping a ledger of each
// (hydra-links.json, hydra-mcp-servers.json) of what it made: only those it changes or removes.

import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { shq } from '../infra/launch-files.js'

export const AGY_CONFIG = join(homedir(), '.gemini', 'config')
export const mcpConfigIn = (dir: string) => join(dir, 'mcp_config.json')
export const hooksConfigIn = (dir: string) => join(dir, 'hooks.json')
export const AGY_MCP_CONFIG = mcpConfigIn(AGY_CONFIG)
export const AGY_HOOKS_CONFIG = hooksConfigIn(AGY_CONFIG)
const TOOL_SERVER = join(import.meta.dir, 'codex-mcp-server.ts')
const HOOK_SCRIPT = join(import.meta.dir, 'agy-hook.ts')

// Rewrites `file` only when `edit` changes something. Throws if the file is not JSON. An empty file counts as `{}`: agy itself leaves a 0-byte mcp_config.json.
function update(file: string, edit: (config: Record<string, unknown>) => boolean): void {
  const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  const config = (text ? JSON.parse(text) : {}) as Record<string, unknown>
  if (!edit(config)) return
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`   // a reader never sees a half-written file
  writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  renameSync(temp, file)
}

/** Make `hydra` an MCP server in agy's config, pointing at this checkout's tool server. Everything else in the file is kept. Throws if the file is not JSON. */
export function registerHydraTools(file = AGY_MCP_CONFIG): void {
  update(file, config => {
    const servers = (config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : undefined) as Record<string, Record<string, unknown> | undefined> | undefined
    const have = servers?.hydra
    if (have?.command === process.execPath && Array.isArray(have.args) && have.args.length === 1 && have.args[0] === TOOL_SERVER) return false
    config.mcpServers = { ...servers, hydra: { ...have, command: process.execPath, args: [TOOL_SERVER] } }
    return true
  })
}

const HOOK_EVENTS = ['SessionStart', 'PreInvocation', 'Stop'] as const

/** Make `hydra` a hook group in agy's hooks file: this checkout's hook script on the session start, before each model call and at each stop. Everything else is kept. Throws if the file is not JSON. */
export function registerHydraHooks(file = AGY_HOOKS_CONFIG): void {
  const want = Object.fromEntries(HOOK_EVENTS.map(e => [e, [{ type: 'command', command: `${shq(process.execPath)} ${shq(HOOK_SCRIPT)} ${e}`, timeout: 10 }]]))
  update(file, config => {
    if (JSON.stringify(config.hydra) === JSON.stringify(want)) return false
    config.hydra = want
    return true
  })
}

type Step = { path: string; target: string | null; replace: boolean; adopt?: false } | { path: string; target: string; replace: false; adopt: true }

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string')

const isStringMap = (v: unknown): v is Record<string, string> => isMap(v) && Object.values(v).every(s => typeof s === 'string')

export function claudeLinks(geminiConfig: string, claudeDir: string | null, made: Record<string, string>): Step[] {
  const gemini = dirname(geminiConfig), agyRules = join(gemini, 'GEMINI.md')
  const there = (path: string) => lstatSync(path, { throwIfNoEntry: false })
  const wanted = new Map<string, string>()
  if (claudeDir !== null) {
    const skills = join(claudeDir, 'skills'), rules = join(claudeDir, 'CLAUDE.md')
    const names = existsSync(skills) ? readdirSync(skills).filter(name => existsSync(join(skills, name, 'SKILL.md'))) : []
    for (const name of names) wanted.set(join(geminiConfig, 'skills', name), join(skills, name))
    const otherRules = [join(gemini, 'AGENTS.md'), join(geminiConfig, 'GEMINI.md'), join(geminiConfig, 'AGENTS.md'), join(geminiConfig, 'rules')]
    if (existsSync(rules) && !otherRules.some(there)) wanted.set(agyRules, rules)
  }
  const placed = (path: string) => path === agyRules || dirname(path) === join(geminiConfig, 'skills')
  const linksTo = (path: string, target: string) => there(path)?.isSymbolicLink() && readlinkSync(path) === target
  const ours = (path: string) => linksTo(path, made[path])
  const steps: Step[] = []
  for (const [path, target] of wanted) {
    if (linksTo(path, target)) { if (made[path] !== target) steps.push({ path, target, replace: false, adopt: true }) }
    else if (!there(path)) steps.push({ path, target, replace: false })
    else if (ours(path)) steps.push({ path, target, replace: true })
  }
  for (const path of Object.keys(made)) if (!wanted.has(path) && placed(path)) steps.push({ path, target: null, replace: !!ours(path) })
  return steps
}

export function linkClaudeCustomizations(geminiConfig: string, claudeDir: string | null): void {
  const log = (line: string) => process.stderr.write(`daemon: agy: ${line}\n`)
  const fail = (what: string, err: unknown) => log(`${what}: ${err instanceof Error ? err.message : err}`)
  try {
    const ledger = join(geminiConfig, 'hydra-links.json')
    update(ledger, made => {
      if (!isStringMap(made)) throw new Error(`${ledger} is not a map of link paths to their targets`)
      const steps = claudeLinks(geminiConfig, claudeDir, made)
      for (const { path, target, replace, adopt } of steps) {
        try {
          if (adopt) { made[path] = target; log(`recorded ${path}, already linked to ${target}`); continue }
          if (replace) { unlinkSync(path); log(`removed ${path}`) }
          delete made[path]
          if (target) {
            mkdirSync(dirname(path), { recursive: true })
            symlinkSync(target, path)
            made[path] = target
            log(`linked ${path} to ${target}`)
          }
        } catch (err) { fail(`could not ${target ? `link ${path} to ${target}` : `remove ${path}`}`, err) }
      }
      return steps.length > 0
    })
  } catch (err) { fail("could not check its links to Claude's skills and CLAUDE.md", err) }
}

type Servers = Record<string, Record<string, unknown>>

const isServers = (v: unknown): v is Servers => isMap(v) && Object.values(v).every(isMap)

const absentOr = (v: unknown, shape: (v: unknown) => boolean) => v == null || shape(v)

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted((v as Record<string, unknown>)[k])])) : v

const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))

const filled = (v: unknown) => v != null && !(typeof v === 'object' && Object.keys(v).length === 0)

function forAgy(server: Record<string, unknown>): Record<string, unknown> | undefined {
  const { type = 'stdio', url, headers, command, args, env } = server
  if (type === 'http' && typeof url === 'string' && url && absentOr(headers, isStringMap)) return { url, ...(filled(headers) && { headers }) }
  if (type === 'stdio' && typeof command === 'string' && command && absentOr(args, isStrings) && absentOr(env, isStringMap)) return { command, ...(filled(args) && { args }), ...(filled(env) && { env }) }
  return undefined
}

export function claudeMcpServers(file: string): Servers {
  const servers = (JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: unknown }).mcpServers ?? {}
  if (!isServers(servers)) throw new Error(`${file}: mcpServers is not a map of server names to their settings`)
  const copies: Servers = {}
  for (const [name, server] of Object.entries(servers)) {
    const copy = forAgy(server)
    if (copy) copies[name] = copy
  }
  return copies
}

export function claudeMcpPlan(wanted: Servers, have: Servers, made: Servers): { servers: Servers; made: Servers } {
  const servers = { ...have }, next: Servers = {}
  for (const [name, entry] of Object.entries(wanted)) {
    if (have[name] === undefined || same(have[name], made[name])) { servers[name] = entry; next[name] = entry }
    else if (same(have[name], entry)) next[name] = entry
  }
  for (const name of Object.keys(made)) if (!(name in wanted) && same(have[name], made[name])) delete servers[name]
  return { servers, made: next }
}

export function copyClaudeMcpServers(geminiConfig: string, claudeDir: string | null): void {
  const log = (line: string) => process.stderr.write(`daemon: agy: ${line}\n`)
  const source = claudeDir === null ? null : join(claudeDir, '.claude.json')
  try {
    const wanted = source === null ? {} : claudeMcpServers(source)
    const ledger = join(geminiConfig, 'hydra-mcp-servers.json')
    update(ledger, made => {
      if (!isServers(made)) throw new Error(`${ledger} is not a map of server names to their settings`)
      let next = made
      update(mcpConfigIn(geminiConfig), config => {
        if (config.mcpServers !== undefined && !isServers(config.mcpServers)) throw new Error(`${mcpConfigIn(geminiConfig)}: mcpServers is not a map of server names to their settings`)
        const have = config.mcpServers ?? {}
        const plan = claudeMcpPlan(wanted, have, made)
        next = plan.made
        for (const name of Object.keys(plan.servers)) if (!same(have[name], plan.servers[name])) log(`copied Claude's MCP server ${name}`)
        for (const name of Object.keys(have)) if (!(name in plan.servers)) log(`removed its copy of Claude's MCP server ${name}`)
        for (const name of Object.keys(made)) if (!(name in next) && name in plan.servers) log(`left Claude's MCP server ${name} to you: it was changed in agy`)
        if (same(have, plan.servers)) return false
        config.mcpServers = plan.servers
        return true
      })
      if (same(made, next)) return false
      for (const name of Object.keys(made)) delete made[name]
      Object.assign(made, next)
      return true
    })
  } catch (err) { log(`could not copy Claude's MCP servers${source ? ` from ${source}` : ''}: ${err instanceof Error ? err.message : err}`) }
  const file = mcpConfigIn(geminiConfig)
  try {
    if (source !== null && statSync(file).mode & 0o077) {
      chmodSync(file, 0o600)
      log(`made ${file} readable only by you`)
    }
  } catch (err) { log(`could not make ${file} readable only by you: ${err instanceof Error ? err.message : err}`) }
}
