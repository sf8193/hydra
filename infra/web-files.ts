// Hydra's own copy of every file in a web chat: `<state>/web-files/<thread>/<message id>/<n>-<name>`, written once, when the message is sent.
// The page is served this copy and a session is given a copy of it, so what a path a session named holds later changes nothing, and a
// session held to its own folder can put nothing here.

import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { join } from 'path'
import { nowMs } from '../shared/clock.js'
import { isWebThread } from '../shared/specialist-name.js'
import { STATE_DIR } from './config.js'

// Asked for, not constants: config.ts makes the gateway that imports this, before it has a state folder to give.
const root = () => join(STATE_DIR, 'web-files')
/** What the page sent and no message has named yet, each in a folder of its id. */
const waiting = () => join(root(), 'waiting')
/** As long as chat history is kept. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000
const KEEP_WAITING_MS = 24 * 60 * 60 * 1000
/** In characters: at 4 bytes each still under a file system's 255. */
const MAX_NAME = 60
const ID = /^[\w-]+$/

const safeName = (name: string): string => name.replace(/[^\p{L}\p{N}._ ()-]/gu, '_').slice(-MAX_NAME) || 'file'
/** A folder's one name for each file: its place in the message, then its name. */
const nameOf = (entry: string): string => entry.slice(entry.indexOf('-') + 1)
const entries = (dir: string): string[] => statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir).sort((a, b) => parseInt(a) - parseInt(b)) : []
/** Undefined for an id that is not one: both can come from outside. */
const folder = (thread: string, message: string): string | undefined => isWebThread(thread) && ID.test(message) ? join(root(), thread, message) : undefined

export type WebFile = { name: string; path: string; size: number }
export function filesOf(thread: string, message: string): WebFile[] {
  const dir = folder(thread, message)
  return dir ? entries(dir).map(e => ({ name: nameOf(e), path: join(dir, e), size: statSync(join(dir, e)).size })) : []
}

/** Saves a file from the page until a message names it by the id returned. */
export function saveWaiting(name: string, data: Uint8Array): string {
  const id = randomUUID()
  mkdirSync(join(waiting(), id), { recursive: true, mode: 0o700 })
  writeFileSync(join(waiting(), id, safeName(name)), data, { flag: 'wx', mode: 0o600 })
  return id
}
export const areWaiting = (ids: readonly string[]): boolean => new Set(ids).size === ids.length && ids.every(id => ID.test(id) && existsSync(join(waiting(), id)))

/** The waiting files become the message's. */
export function attach(thread: string, message: string, ids: readonly string[]): void {
  const dir = ids.length ? folder(thread, message) : undefined
  if (!dir) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [i, id] of ids.entries()) {
    const name = readdirSync(join(waiting(), id))[0]!
    renameSync(join(waiting(), id, name), join(dir, `${i}-${name}`))
    rmSync(join(waiting(), id), { recursive: true })
  }
}
/** Copies what a session sent, already checked as sendable. */
export function keep(thread: string, message: string, paths: readonly string[]): void {
  const dir = paths.length ? folder(thread, message) : undefined
  if (!dir) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [i, p] of paths.entries()) copyFileSync(p, join(dir, `${i}-${safeName(p.slice(p.lastIndexOf('/') + 1))}`), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
}
export function drop(thread: string, message: string): void {
  const dir = folder(thread, message)
  if (dir) rmSync(dir, { recursive: true, force: true })
}

/** What each message's files are called. A message a log holds without its files (send_to_thread's) has them here all the same. */
export function named<M extends { id: string; files: string[] }>(thread: string, messages: readonly M[]): M[] {
  const kept = new Set(isWebThread(thread) ? entries(join(root(), thread)) : [])
  return messages.map(m => {
    const files = kept.has(m.id) ? filesOf(thread, m.id).map(f => f.name) : m.files.map(f => f.slice(f.lastIndexOf('/') + 1))
    return files.length || m.files.length ? { ...m, files } : m
  })
}
export const contents = (thread: string, message: string): { name: string; data: Uint8Array; size: number }[] =>
  filesOf(thread, message).map(f => ({ name: f.name, size: f.size, data: readFileSync(f.path) }))

/** Forgets the files of messages past the history, and those no message ever named. */
export function pruneWebFiles(now = nowMs()): void {
  for (const thread of entries(root())) for (const e of entries(join(root(), thread))) {
    const dir = join(root(), thread, e)
    if (now - statSync(dir).mtimeMs > (thread === 'waiting' ? KEEP_WAITING_MS : KEEP_MS)) rmSync(dir, { recursive: true, force: true })
  }
}
