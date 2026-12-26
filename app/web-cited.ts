// The files a session names in chat, read for Preview. The browser names a message and which of its files; the path comes from the message.
//
// What may be read: a plain text file, inside one of the folders of the chat's sessions, in a git repository there that is not the whole
// home folder, that git does not ignore. Never a hidden file, a key or a secret by its name, a private key by its words, or hydra's state.

import { execFile } from 'child_process'
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { homedir, networkInterfaces } from 'os'
import { basename, dirname, isAbsolute, join, relative } from 'path'
import { promisify } from 'util'
import { STATE_DIR } from '../infra/config.js'
import { isUnder } from '../infra/path-containment.js'
import { citedIn, type Cite, type CitedFileResponse, type CitedResponse } from '../shared/cited.js'
import type { ChatMessage } from '../shared/chat-entry.js'

/** The folders of a chat's sessions: the worktrees they made, and where they were launched. */
export type Folders = { worktrees: string[]; launches: string[] }

const MAX_BYTES = 400_000
/** How long whether a name opens is kept: a chat is asked again with each new message that names a file. */
const KEPT_MS = 60_000

const run = promisify(execFile)
/** What git printed; undefined when it failed, as it does outside a repository. The repository is read without its own git settings. */
const git = (dir: string, ...args: string[]): Promise<string | undefined> =>
  run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-C', dir, ...args],
    { timeout: 5000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } }).then(r => r.stdout, () => undefined)

const tilde = (path: string) => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
const real = (path: string): string | undefined => { try { return realpathSync(path) } catch { return undefined } }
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
 * leads nowhere. `folders`: the file, after all links, must be inside one.
 */
export async function readCited(candidate: string, folders: readonly string[]): Promise<{ text: string; path: string; name: string } | { refused: string }> {
  let fd: number
  // Without waiting, so that a pipe cannot hold the daemon.
  try { fd = openSync(candidate, constants.O_RDONLY | constants.O_NONBLOCK) } catch { return { refused: 'there is no such file' } }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile()) return { refused: 'it is not a file' }
    const path = real(candidate)
    const now = path === undefined ? undefined : statSync(path)
    if (!path || now!.ino !== opened.ino || now!.dev !== opened.dev) return { refused: 'it changed while it was being read' }
    const within = folders.filter(f => !tooWide(f) && isUnder(path, f, { realpath: true }))
    if (!within.length) return { refused: 'it is outside this session\'s folders' }
    // Under a folder of the session's, not only within its own project: a project can itself sit in a hidden folder.
    if (within.every(f => hidden(relative(real(f)!, path)))) return { refused: 'it is a hidden file' }
    // A second name for a file can be of one that is anywhere.
    if (opened.nlink > 1 || isUnder(path, STATE_DIR, { realpath: true })) return { refused: 'hydra does not show this file' }
    const top = (await git(dirname(path), 'rev-parse', '--show-toplevel'))?.trim()
    if (!top || tooWide(top)) return { refused: 'it is not in a project' }
    const name = relative(top, path)
    if (hidden(name)) return { refused: 'it is a hidden file' }
    if (SECRET.test(basename(name))) return { refused: 'its name says it holds a secret' }
    if (!await git(top, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `:(literal)${name}`)) return { refused: 'git ignores it' }
    if (await ignoredAround(path, top, folders)) return { refused: 'git ignores it' }
    if (opened.size > MAX_BYTES) return { refused: 'it is too large to show' }
    const bytes = readFileSync(fd)
    if (bytes.length > MAX_BYTES) return { refused: 'it is too large to show' }
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return { refused: 'it is not text' } }
    if (text.includes('\0')) return { refused: 'it is not text' }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text)) return { refused: 'it holds a private key' }
    return { text, path, name: `${basename(top)}/${name}` }
  } finally { closeSync(fd) }
}

const isRepo = (dir: string): boolean => { try { return statSync(join(dir, '.git')).isDirectory() } catch { return false } }
/** The repositories directly in a folder. A linked worktree (its `.git` is a file) repeats a repository's files, so it is left out. */
const reposIn = (dir: string): string[] => { try { return readdirSync(dir).filter(n => !n.startsWith('.')).map(n => join(dir, n)).filter(isRepo) } catch { return [] } }

/**
 * The file each name leads to; undefined where it leads to none, or to more than one and so would be a guess. Looked for in the sessions'
 * worktrees, then their launch folders, then the projects directly in those: first at the path as written, then as the end of a file's that git does not ignore.
 */
export async function resolve(cites: readonly Cite[], { worktrees, launches }: Folders): Promise<(string | undefined)[]> {
  const folders = [...worktrees, ...launches].filter(f => !tooWide(f))
  if (!folders.length) return cites.map(() => undefined)
  const places = [worktrees, launches, launches.flatMap(reposIn)].map(dirs => [...new Set(dirs.filter(d => !tooWide(d)))])
  // `many` and `none` are no link, and end the search.
  const found: (string | undefined)[] = cites.map(() => undefined)
  const take = async (at: number, candidates: string[]) => {
    const hits = new Set<string>()
    if (candidates.length > MAX_CANDIDATES) found[at] = 'many'
    else for (const c of candidates) {
      const got = await readCited(c, folders)
      if ('path' in got) hits.add(got.path)
      if (hits.size > 1) break
    }
    if (hits.size) found[at] = hits.size > 1 ? 'many' : [...hits][0]
  }
  for (const dirs of places) {
    for (const [at, { path }] of cites.entries()) {
      const full = tilde(path)
      if (found[at]) continue
      const there = (isAbsolute(full) ? [full] : dirs.map(d => join(d, full))).filter(c => real(c))
      await take(at, there)
      // The file is there as written and is not shown: another of its name must not stand in for it.
      if (there.length) found[at] ??= 'none'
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
  return found.map(f => f === 'many' || f === 'none' ? undefined : f)
}

export type CitedDeps = { messages: (thread: string) => ChatMessage[]; folders: (thread: string) => Folders }

/** A session's own words only: a name someone else wrote is not the session naming a file. */
const citingIn = (messages: readonly ChatMessage[]) => messages.flatMap(m => m.from.who === 'session' ? [{ id: m.id, cites: citedIn(m.text) }].filter(c => c.cites.length) : [])

export function citedReader(deps: CitedDeps) {
  const kept = new Map<string, { at: number; opens: boolean }>()
  /** The looks under way, which one asked meanwhile shares. */
  const looking = new Map<string, Promise<CitedResponse>>()
  const look = async (thread: string, citing: ReturnType<typeof citingIn>, now: number): Promise<CitedResponse> => {
    const folders = deps.folders(thread)
    const keyOf = (c: Cite) => JSON.stringify([folders, c.path])
    // All at once: each name not found as written is looked for through every project.
    const unknown = [...new Map(citing.flatMap(c => c.cites).filter(c => !(now - (kept.get(keyOf(c))?.at ?? -KEPT_MS) < KEPT_MS)).map(c => [keyOf(c), c])).values()]
    const found = await resolve(unknown, folders)
    unknown.forEach((c, i) => kept.set(keyOf(c), { at: now, opens: found[i] !== undefined }))
    const open: CitedResponse['open'] = {}
    for (const { id, cites } of citing) {
      open[id] = cites.filter(c => kept.get(keyOf(c))?.opens).map(c => c.span)
    }
    return { open }
  }
  return {
    list(thread: string, now: number): Promise<CitedResponse> {
      // Shared only by one asking about the same messages: a new one is not in the look under way.
      const citing = citingIn(deps.messages(thread)), key = JSON.stringify([thread, citing.map(c => c.id)])
      let was = looking.get(key)
      if (!was) looking.set(key, was = look(thread, citing, now).finally(() => looking.delete(key)))
      return was
    },
    /** `mine`: the browser is on this computer, so its Cursor can open the file. */
    async file(thread: string, message: string, n: number, mine: boolean): Promise<CitedFileResponse | { refused: string }> {
      const cite = citingIn(deps.messages(thread)).find(c => c.id === message)?.cites[n]
      if (!cite) return { refused: 'that message names no such file' }
      const folders = deps.folders(thread)
      const [path] = await resolve([cite], folders)
      if (!path) return { refused: 'it was not found, more than one file has that name, or hydra does not show it' }
      // Read again from its own path: the answer is of what is opened now.
      const got = await readCited(path, [...folders.worktrees, ...folders.launches])
      if ('refused' in got) return got
      return { name: got.name, text: got.text, ...(cite.line !== undefined && { line: cite.line }), ...(mine && { cursor: `cursor://file${encodeURI(got.path)}${cite.line === undefined ? '' : `:${cite.line}`}` }) }
    },
  }
}

/** Whether a request is from this computer: through its own door, or from its own address on the network (the app opened by its Tailscale name). */
export const fromThisComputer = (device: string | undefined): boolean =>
  device === undefined || Object.values(networkInterfaces()).some(all => all?.some(i => i.address === device))
