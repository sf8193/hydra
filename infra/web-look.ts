// What the web app calls itself and its icon: files in the state folder, set from the settings screen. The icon is one choice: an uploaded
// picture (web-icon.png) or the name of a built-in one (web-icon.txt). Setting either removes the other, and where both are left the picture counts.

import { readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { DEFAULT_WEB_NAME } from '../shared/constants.js'
import { DEFAULT_ICON, ICON_MAX, isBuiltInIcon, NAME_MAX, type BuiltInIcon } from '../shared/web-look.js'
import { atomicWriteFileSync } from './atomic-write.js'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** `builtIn`: the built-in icon in use, null under an uploaded one. `icon`: the uploaded picture, read when asked for: the page asks for the version far more often than for the file. */
export type WebLook = { name: string; nameVersion: string; iconVersion: string; builtIn: BuiltInIcon | null; icon: () => Buffer | undefined }
export type LookChange = { name?: string | null; icon?: Buffer | BuiltInIcon | null }

const nameFile = (dir: string) => join(dir, 'web-name.txt')
const uploadFile = (dir: string) => join(dir, 'web-icon.png')
const builtInFile = (dir: string) => join(dir, 'web-icon.txt')

export function readLook(dir: string): WebLook {
  // A reset can take either file between a check and a read, so each read is the check.
  const text = (file: string): string => { try { return readFileSync(file, 'utf8').trim() } catch { return '' } }
  const name = text(nameFile(dir))
  const stamp = (file: string): string => { try { return String(Math.round(statSync(file).mtimeMs)) } catch { return '' } }
  const uploaded = stamp(uploadFile(dir)), chosen = text(builtInFile(dir))
  // A name this hydra does not have is one a newer hydra saved.
  const builtIn = isBuiltInIcon(chosen) ? chosen : DEFAULT_ICON
  return {
    name: name || DEFAULT_WEB_NAME, nameVersion: name ? stamp(nameFile(dir)) : '',
    iconVersion: uploaded || (builtIn === DEFAULT_ICON ? '' : stamp(builtInFile(dir))), builtIn: uploaded ? null : builtIn,
    icon: () => { try { return readFileSync(uploadFile(dir)) } catch { return undefined } },
  }
}

/** The width of a PNG, from its header; the default size where the header is too short or says none. */
export const pngWidth = (png: Buffer): number => (png.length >= 24 && png.readUInt32BE(16)) || 512

/** Undefined: done. Otherwise why not: a refusal changes nothing; a failed write may have changed the name and not the icon. `null` puts back the default. */
export function writeLook(dir: string, { name, icon }: LookChange): string | undefined {
  const trimmed = typeof name === 'string' ? name.trim() : name
  if (typeof trimmed === 'string' && (!trimmed || [...trimmed].length > NAME_MAX || /\p{Cc}/u.test(trimmed))) return `a name is 1 to ${NAME_MAX} characters, with no control characters`
  if (icon instanceof Buffer && (icon.length > ICON_MAX || !icon.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))) return `the icon must be a PNG of at most ${ICON_MAX / 1024} KB`
  try {
    if (trimmed === null || trimmed === DEFAULT_WEB_NAME) rmSync(nameFile(dir), { force: true })
    else if (trimmed !== undefined) atomicWriteFileSync(nameFile(dir), trimmed)
    if (icon === undefined) return undefined
    // The new choice is written before the old one goes, so a stop between the two loses neither.
    if (icon instanceof Buffer) atomicWriteFileSync(uploadFile(dir), icon)
    else if (icon !== null && icon !== DEFAULT_ICON) atomicWriteFileSync(builtInFile(dir), icon)
    if (icon instanceof Buffer || icon === null || icon === DEFAULT_ICON) rmSync(builtInFile(dir), { force: true })
    if (!(icon instanceof Buffer)) rmSync(uploadFile(dir), { force: true })
  } catch (err) { return `could not save it: ${err instanceof Error ? err.message : err}` }
  return undefined
}
