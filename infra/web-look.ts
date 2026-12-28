// What the web app calls itself and its icon: two files in the state folder, set from the settings screen.

import { readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { DEFAULT_WEB_NAME } from '../shared/constants.js'
import { ICON_MAX, NAME_MAX } from '../shared/web-look.js'
import { atomicWriteFileSync } from './atomic-write.js'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** `icon` is read when asked for: the page asks for the version far more often than for the file. */
export type WebLook = { name: string; nameVersion: string; iconVersion: string; icon: () => Buffer | undefined }
export type LookChange = { name?: string | null; icon?: Buffer | null }

const nameFile = (dir: string) => join(dir, 'web-name.txt')
const iconFile = (dir: string) => join(dir, 'web-icon.png')

export function readLook(dir: string): WebLook {
  // A reset can take either file between a check and a read, so each read is the check.
  const name = (() => { try { return readFileSync(nameFile(dir), 'utf8').trim() } catch { return '' } })()
  const stamp = (file: string): string => { try { return String(Math.round(statSync(file).mtimeMs)) } catch { return '' } }
  return { name: name || DEFAULT_WEB_NAME, nameVersion: name ? stamp(nameFile(dir)) : '', iconVersion: stamp(iconFile(dir)), icon: () => { try { return readFileSync(iconFile(dir)) } catch { return undefined } } }
}

/** The width of a PNG, from its header; the default size where the header is too short or says none. */
export const pngWidth = (png: Buffer): number => (png.length >= 24 && png.readUInt32BE(16)) || 512

/** Undefined: done. Otherwise why not: a refusal changes nothing; a failed write may have changed the name and not the icon. `null` puts back the default. */
export function writeLook(dir: string, { name, icon }: LookChange): string | undefined {
  const trimmed = typeof name === 'string' ? name.trim() : name
  if (typeof trimmed === 'string' && (!trimmed || [...trimmed].length > NAME_MAX || /\p{Cc}/u.test(trimmed))) return `a name is 1 to ${NAME_MAX} characters, with no control characters`
  if (icon && (icon.length > ICON_MAX || !icon.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))) return `the icon must be a PNG of at most ${ICON_MAX / 1024} KB`
  try {
    if (trimmed === null || trimmed === DEFAULT_WEB_NAME) rmSync(nameFile(dir), { force: true })
    else if (trimmed !== undefined) atomicWriteFileSync(nameFile(dir), trimmed)
    if (icon === null) rmSync(iconFile(dir), { force: true })
    else if (icon) atomicWriteFileSync(iconFile(dir), icon)
  } catch (err) { return `could not save it: ${err instanceof Error ? err.message : err}` }
  return undefined
}
