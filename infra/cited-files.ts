// Safe reader and resolver for files a session names in chat (Preview).
// Tier 1 with zero infra/config.ts import so `LocalHost` can serve `cited_resolve` / `cited_read` on remote workers.
//
// What may be read: a plain text file, inside one of the folders of the chat's sessions, in a git repository there that is not the whole
// home folder, that git does not ignore. Never a hidden file, a key or a secret by its name, a private key by its words, or hydra's state.

import { execFile } from 'child_process'
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'fs'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, join, relative } from 'path'
import { promisify } from 'util'
import type { Cite } from '../shared/cited.js'
import { MAX_CITED_BYTES, type CitedFolders } from '../shared/host-protocol.js'
import { isUnder } from './path-containment.js'
import { STATE_DIR } from './state-dir.js'

/** The folders of a chat's sessions: the worktrees they made, and where they were launched. */
export type Folders = CitedFolders

const run = promisify(execFile)
/** What git printed; undefined when it failed, as it does outside a repository. The repository is read without its own git settings. */
const git = (dir: string, ...args: string[]): Promise<string | undefined> =>
  run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-C', dir, ...args],
    { timeout: 5000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } }).then(r => r.stdout, () => undefined)

const tilde = (path: string) => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
const real = (path: string): string | undefined => { try { return realpathSync(path) } catch { return undefined } }
const statOf = (path: string): Stats | undefined => { try { return statSync(path) } catch { return undefined } }
/** The home folder and the disk are too much to be a session's folder or a project. */
const tooWide = (dir: string) => dir === '/' || isUnder(homedir(), dir, { realpath: true })

const SECRET = /\.(pem|key|p12|pfx|jks|keystore|env)$|^id_(rsa|dsa|ecdsa|ed25519)|(^|[._-])(credentials|secrets?)([._-]|$)|(^|[._-])tokens?\.(json|ya?ml|toml|txt)$/i
const hidden = (name: string) => name.split('/').some(part => part.startsWith('.'))
/** How many files one name is looked at among: past this it says nothing about which was meant. */
const MAX_CANDIDATES = 20
/** How many names go to git at once, so that its command line stays one the system takes. */
const AT_ONCE = 100

/** Whether a project around this one, inside the session's folders, ignores it: a repository of its own is no way round that. */
async function ignoredAround(path: string, top: string, folders: readonly string[]): Promise<boolean> {
  for (let inner = top, dir = dirname(top); !folders.some(f => real(f) === inner) && folders.some(f => isUnder(dir, f, { realpath: true })); inner = dir, dir = dirname(dir)) {
    if (!existsSync(join(dir, '.git'))) continue
    // Its folder and the file: a rule can name either.
    for (const asked of [top, path]) if (await git(dir, 'check-ignore', '--', asked) !== undefined) return true
  }
  return false
}

/**
 * A file's text, or why it is not shown. It is opened first and everything is checked of what was opened, so a link swapped in meanwhile
 * leads nowhere. `folders`: the file, after all links, must be inside one. `stateDir`: refused as hydra's state (far host passes its own).
 */
export async function readCited(candidate: string, folders: readonly string[], stateDir: string = STATE_DIR): Promise<{ text: string; path: string; name: string } | { refused: string }> {
  let fd: number
  // Without waiting, so that a pipe cannot hold the daemon.
  try { fd = openSync(candidate, constants.O_RDONLY | constants.O_NONBLOCK) } catch { return { refused: 'there is no such file' } }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile()) return { refused: 'it is not a file' }
    const path = real(candidate)
    const now = path === undefined ? undefined : statOf(path)
    if (!path || now?.ino !== opened.ino || now.dev !== opened.dev) return { refused: 'it changed while it was being read' }
    const within = folders.filter(f => !tooWide(f) && isUnder(path, f, { realpath: true }))
    if (!within.length) return { refused: 'it is outside this session\'s folders' }
    // Under a folder of the session's, not only within its own project: a project can itself sit in a hidden folder.
    if (within.every(f => hidden(relative(real(f)!, path)))) return { refused: 'it is a hidden file' }
    // A second name for a file can be of one that is anywhere.
    if (opened.nlink > 1 || isUnder(path, stateDir, { realpath: true })) return { refused: 'hydra does not show this file' }
    const top = (await git(dirname(path), 'rev-parse', '--show-toplevel'))?.trim()
    if (!top || tooWide(top)) return { refused: 'it is not in a project' }
    const name = relative(top, path)
    if (hidden(name)) return { refused: 'it is a hidden file' }
    if (SECRET.test(basename(name))) return { refused: 'its name says it holds a secret' }
    if (!await git(top, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `:(literal)${name}`)) return { refused: 'git ignores it' }
    if (await ignoredAround(path, top, folders)) return { refused: 'git ignores it' }
    if (opened.size > MAX_CITED_BYTES) return { refused: 'it is too large to show' }
    const bytes = readFileSync(fd)
    if (bytes.length > MAX_CITED_BYTES) return { refused: 'it is too large to show' }
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return { refused: 'it is not text' } }
    if (text.includes('\0')) return { refused: 'it is not text' }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text)) return { refused: 'it holds a private key' }
    return { text, path, name: `${basename(top)}/${name}` }
  } finally { closeSync(fd) }
}

const isRepo = (dir: string): boolean => !!statOf(join(dir, '.git'))?.isDirectory()
/** The repositories directly in a folder. A linked worktree (its `.git` is a file) repeats a repository's files, so it is left out. */
const reposIn = (dir: string): string[] => { try { return readdirSync(dir).filter(n => !n.startsWith('.')).map(n => join(dir, n)).filter(isRepo) } catch { return [] } }

/** What a name leads to. `refused`: the file is there at the path as written, and is not shown. `not_found`: none, or more than one and so would be a guess. */
type Found = { kind: 'file'; path: string } | { kind: 'refused'; reason: string } | { kind: 'not_found' }

/**
 * What each name leads to. Looked for in the sessions'
 * worktrees, then their launch folders, then the projects directly in those: first at the path as written, then as the end of a file's that git does not ignore.
 */
export async function findCited(cites: readonly Cite[], { worktrees, launches }: Folders, stateDir: string = STATE_DIR): Promise<Found[]> {
  const folders = [...worktrees, ...launches].filter(f => !tooWide(f))
  if (!folders.length) return cites.map(() => ({ kind: 'not_found' }))
  const places = [worktrees, launches, launches.flatMap(reposIn)].map(dirs => [...new Set(dirs.filter(d => !tooWide(d)))])
  // An answer of any kind ends the search for its name.
  const found: (Found | undefined)[] = cites.map(() => undefined)
  /** Settles the name if the candidates do; else why the first of them is not shown. */
  const take = async (at: number, candidates: string[]): Promise<string | undefined> => {
    const hits = new Set<string>()
    let refused: string | undefined
    if (candidates.length > MAX_CANDIDATES) found[at] = { kind: 'not_found' }
    else for (const c of candidates) {
      const got = await readCited(c, folders, stateDir)
      if ('path' in got) hits.add(got.path)
      else refused ??= got.refused
      if (hits.size > 1) break
    }
    if (hits.size) found[at] = hits.size > 1 ? { kind: 'not_found' } : { kind: 'file', path: [...hits][0]! }
    return refused
  }
  for (const dirs of places) {
    for (const [at, { path }] of cites.entries()) {
      const full = tilde(path)
      if (found[at]) continue
      const there = (isAbsolute(full) ? [full] : dirs.map(d => join(d, full))).filter(c => real(c))
      const refused = await take(at, there)
      // The file is there as written and is not shown: another of its name must not stand in for it.
      if (refused !== undefined) found[at] ??= { kind: 'refused', reason: refused }
    }
  }
  for (const dirs of places) {
    const want = cites.map((c, at) => ({ at, path: c.path })).filter(w => !found[w.at] && !/^[~/]/.test(w.path))
    if (!want.length) break
    const listedIn: string[] = []
    for (const dir of dirs) {
      for (let i = 0; i < want.length; i += AT_ONCE) {
        const listed = await git(dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...want.slice(i, i + AT_ONCE).flatMap(w => [`:(literal)${w.path}`, `:(glob)**/${w.path}`]))
        listedIn.push(...(listed?.split('\0').filter(Boolean) ?? []).map(f => join(dir, f)))
      }
    }
    for (const { at, path } of want) await take(at, listedIn.filter(f => f.endsWith(`/${path}`)))
  }
  return found.map(f => f ?? { kind: 'not_found' })
}

/** The file each name leads to, if it leads to one that is shown. */
export const resolve = async (cites: readonly Cite[], folders: Folders, stateDir?: string): Promise<(string | undefined)[]> =>
  (await findCited(cites, folders, stateDir)).map(f => f.kind === 'file' ? f.path : undefined)
