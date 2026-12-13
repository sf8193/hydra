// A value a launch's shell needs that must never be on a command line (a token): written to a 0600 file, with the `&&` step that
// exports it and removes the file. Every launch step that carries a token is written here: a session's (launch-files.ts) and
// main's (cli/main-signin.ts). No state-dir import, so the CLI can load it.

import { chmodSync, writeFileSync } from 'fs'

export const shq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"

/** Writes `value` to `path` (0600; its folder must exist) and gives the step that exports it as `name` and removes the file. */
export function writeExported(path: string, name: string, value: string): { path: string; load: string } {
  writeFileSync(path, value, { mode: 0o600 })
  chmodSync(path, 0o600)
  // A bare assignment takes its substitution's status (`export X=$(...)` would not): an unreadable file stops the launch.
  return { path, load: `${name}=$(cat ${shq(path)}) && export ${name} && rm -f ${shq(path)}` }
}
