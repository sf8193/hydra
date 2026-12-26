// The two files the settings screen writes: `[gateways.web] hydras` in hydra.toml, and the one HYDRA_MODEL line of the state .env.
// The .env holds tokens: nothing read from it is returned or logged.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { formatIssues, loadHydraConfig } from '../config/load.js'
import { HYDRA_TOML, isTable, type Doc } from '../config/toml-doc.js'
import type { LoadEnv } from '../config/types.js'
import { HYDRA_NAME_RE } from '../shared/constants.js'
import type { ComputersRequest } from '../shared/web-settings.js'
import { withHydraTomlLock, writeIfUnchanged } from './append.js'
import { atomicWriteFileSync } from './atomic-write.js'

const HEADER = /^[ \t]*\[gateways\.web\.hydras\][^\n]*\n?/m
const INLINE = /^[ \t]*hydras[ \t]*=[ \t]*\{/m

/** The file as a value, with the computers left out: two files that agree here differ in nothing but them. */
const rest = (doc: Doc): Doc => {
  const out = structuredClone(doc)
  const gateways = out.gateways as Doc | undefined, web = gateways?.web as Doc | undefined
  if (web) delete web.hydras
  if (web && !Object.keys(web).length) delete gateways!.web
  if (gateways && !Object.keys(gateways).length) delete out.gateways
  return out
}
const computersIn = (doc: Doc): Doc => { const h = ((doc.gateways as Doc | undefined)?.web as Doc | undefined)?.hydras; return isTable(h) ? h : {} }

/** The texts that might be the file with that change. Each is checked before it is believed. */
function candidates(text: string, change: ComputersRequest, name: string): string[] {
  if ('add' in change) {
    const pair = `${JSON.stringify(name)} = ${JSON.stringify(change.add.address)}`
    if (HEADER.test(text)) return [text.replace(HEADER, h => `${h.replace(/\n?$/, '\n')}${pair}\n`)]
    if (INLINE.test(text)) return [text.replace(INLINE, open => `${open} ${pair},`).replace(/,([ \t]*)\}/, '$1}')]
    return [`${text.replace(/\n*$/, '\n')}\n[gateways.web.hydras]\n${pair}\n`]
  }
  // The name is letters, digits, spaces and dashes, so it needs no escaping in a pattern.
  const pair = new RegExp(`(?:"${name}"|'${name}'|${name})[ \\t]*=[ \\t]*(?:"[^"\\n]*"|'[^'\\n]*')[ \\t]*`, 'g')
  return [...text.matchAll(pair)].flatMap(m => {
    const before = text.slice(0, m.index), after = text.slice(m.index + m[0].length)
    // A whole line, then a pair of an inline table with the comma after it or before it.
    return [before.replace(/[ \t]*$/, '') + after.replace(/^\n/, ''), before + after.replace(/^,[ \t]*/, ''), before.replace(/,[ \t]*$/, ' ') + after]
  })
}

/** Adds or removes one computer, keeping every other byte of meaning; a string says why nothing was written. */
export function changeComputers(stateDir: string, env: LoadEnv, change: ComputersRequest): string | undefined {
  const path = join(stateDir, HYDRA_TOML)
  if (!existsSync(path)) return `there is no ${HYDRA_TOML} to change`
  return withHydraTomlLock(stateDir, () => {
    const text = readFileSync(path, 'utf8')
    let doc: Doc
    try { doc = Bun.TOML.parse(text) as Doc } catch (e) { return `hydra.toml isn't valid TOML (${(e as Error).message}); fix it first` }
    const had = computersIn(doc)
    const name = 'add' in change ? change.add.name : Object.keys(had).find(n => had[n] === change.remove)
    if (name === undefined) return 'there is no computer at that address'
    if (!HYDRA_NAME_RE.test(name)) return 'a name is 1 to 20 letters, digits, spaces or dashes'
    if ('add' in change && Object.keys(had).some(n => n.toLowerCase() === name.toLowerCase())) return `there is already a computer called ${name}`
    const want: Doc = { ...had }
    if ('add' in change) want[name] = change.add.address; else delete want[name]
    const next = candidates(text, change, name).find(t => {
      try {
        const parsed = Bun.TOML.parse(t) as Doc
        return Bun.deepEquals(rest(parsed), rest(doc)) && Bun.deepEquals({ ...computersIn(parsed) }, want)
      } catch { return false }
    })
    // An address the loader refuses is said in its words; a file written in a way this can't edit is left to a hand.
    if (next === undefined) return "couldn't change that line safely: edit [gateways.web] hydras in hydra.toml by hand"
    const loaded = loadHydraConfig(next, env)
    if (!loaded.ok) return formatIssues(loaded.errors)
    return writeIfUnchanged(stateDir, text, next)
  }, error => error)
}

const MODEL_LINE = /^[ \t]*(?:export[ \t]+)?HYDRA_MODEL=.*$/gm

/** Sets HYDRA_MODEL in the .env at `path`, every other line as it was. `model` is one hydra knows, never free text. */
export function writeSpawnModel(path: string, model: string): void {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const line = `HYDRA_MODEL=${model}`
  const next = text.search(MODEL_LINE) >= 0 ? text.replace(MODEL_LINE, line) : `${text.replace(/\n?$/, text ? '\n' : '')}${line}\n`
  atomicWriteFileSync(path, next, 0o600)
}
