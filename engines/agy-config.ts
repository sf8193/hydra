// What hydra keeps in agy's config files: the `hydra` MCP server (the tools reach agy through the stdio server Codex uses, engines/codex-mcp-server.ts) and the
// `hydra` hooks (engines/agy-hook.ts: the conversation id, working or idle). agy reads both only from these files, so they are there for the operator's own agy
// runs too (the hook then records nothing; `/mcp` lists `hydra` as failed, harmless). The entries point at the checkout that launched last: run one hydra daemon per user.
// It also links the operator's Claude skills and CLAUDE.md where agy reads them, and keeps a ledger (hydra-links.json) of the links it made: only those it repoints or removes.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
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
  writeFileSync(temp, JSON.stringify(config, null, 2) + '\n')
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

const isLedger = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(target => typeof target === 'string')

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
      if (!isLedger(made)) throw new Error(`${ledger} is not a map of link paths to their targets`)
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
