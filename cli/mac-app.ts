// `hydra web app`: a small Hydra app in ~/Applications, for Spotlight and the Dock, that opens this computer's web app in a window of its own
// (mac-app.swift, compiled here), or in a browser's where this Mac can't compile it. It wears the icon in use in the web app's settings, and
// opens the address in use, as they were when the command ran: run it again after a change.

import { spawnSync } from 'child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { webPorts } from '../infra/tailscale.js'
import { readLook, type WebLook } from '../infra/web-look.js'
import { DEFAULT_ICON } from '../shared/web-look.js'

/** Marks an app as made here, so no other app of the same name is replaced or removed. */
const BUNDLE_ID = 'hydra.web.app'

export const macAppPath = (home: string = homedir()): string => join(home, 'Applications', 'Hydra.app')
const ours = (app: string): boolean => { try { return readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8').includes(`<string>${BUNDLE_ID}</string>`) } catch { return false } }

const plist = (url: string, native: boolean) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleName</key><string>Hydra</string>
<key>CFBundleExecutable</key><string>Hydra</string>
<key>CFBundleIconFile</key><string>Hydra</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>HydraAddress</key><string>${url}</string>
${native ? `<key>NSHighResolutionCapable</key><true/>
<key>NSMicrophoneUsageDescription</key><string>To dictate into hydra's message boxes.</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>` : `<key>LSUIElement</key><true/>
<key>LSArchitecturePriority</key><array><string>arm64</string><string>x86_64</string></array>`}
</dict></plist>
`
/** The browser version. Chrome, Edge and Brave can open an address in a window with no tabs. With none of them, it opens in the browser this Mac uses for links. */
const launcher = (url: string) => `#!/bin/sh
for browser in com.google.Chrome com.microsoft.edgemac com.brave.Browser; do
  /usr/bin/open -n -b "$browser" --args --app=${url} 2>/dev/null && exit 0
done
exec /usr/bin/open ${url}
`

/** Apple's Swift compiler, or undefined. Asked for in this order, as without the command line tools `xcrun` puts up a window offering to install them. */
export function swiftCompiler(): string | undefined {
  if (spawnSync('/usr/bin/xcode-select', ['-p']).status !== 0) return undefined
  // Run by this name, which finds the SDK too; the compiler's own path does not.
  return spawnSync('/usr/bin/xcrun', ['--find', 'swiftc']).status === 0 ? '/usr/bin/swiftc' : undefined
}

function run(command: string, args: string[], failed: string): void {
  const ran = spawnSync(command, args, { encoding: 'utf8' })
  const said = (ran.stderr || ran.stdout || '').trim()
  // The compiler's first error is one line of many; the code it quotes can hold the word too.
  const first = /^(?:.*:\d+: )?error: .*$/m.exec(said)?.[0]
  if (ran.status !== 0) throw new Error(`${failed}: ${first || said || ran.error?.message || (ran.signal ? `killed by ${ran.signal}` : `exit code ${ran.status}`)}`)
}

/** An uploaded picture as the Mac's icon format. */
function icnsOf(png: Buffer, to: string): void {
  const from = `${to}.png`
  writeFileSync(from, png)
  run('/usr/bin/sips', ['-s', 'format', 'icns', from, '--out', to], 'could not make its icon')
  rmSync(from)
}

/** What was made: a window of its own, or a browser's and why. */
type Made = { browser?: string }

/** Puts the app there, or a fresh one in its place; throws why not. `swiftc`: undefined where this Mac has none. */
export function makeMacApp(look: Pick<WebLook, 'builtIn' | 'icon'>, url: string, app: string, swiftc: string | undefined): Made {
  if (existsSync(app) && !ours(app)) throw new Error(`${app} is another app: move or rename it, then run this again`)
  const folder = join(app, '..')
  mkdirSync(folder, { recursive: true })
  // Built beside it, so a failure to build leaves the app that was there.
  const work = mkdtempSync(join(folder, '.hydra-app-'))
  try {
    const contents = join(work, 'Contents'), icon = join(contents, 'Resources', 'Hydra.icns'), program = join(contents, 'MacOS', 'Hydra')
    mkdirSync(join(contents, 'Resources'), { recursive: true })
    mkdirSync(join(contents, 'MacOS'))
    const uploaded = look.icon()
    if (uploaded) icnsOf(uploaded, icon)
    else cpSync(join(import.meta.dir, '../brand/icons', look.builtIn ?? DEFAULT_ICON, 'macos', 'Hydra.icns'), icon)
    let browser = swiftc ? undefined : "this Mac has no Swift compiler (`xcode-select --install` gets it)"
    if (swiftc) try { run(swiftc, [join(import.meta.dir, 'mac-app.swift'), '-o', program], 'the Swift compiler refused it') } catch (err) { browser = (err as Error).message }
    if (browser) { writeFileSync(program, launcher(url)); chmodSync(program, 0o755) }
    writeFileSync(join(contents, 'Info.plist'), plist(url, !browser))
    chmodSync(work, 0o755)
    // Signed for this Mac only, with no Apple account: macOS keeps the answer about the microphone by it.
    if (!browser) run('/usr/bin/codesign', ['--force', '--sign', '-', work], 'could not sign it')
    // Only a stop between these two lines leaves no app; running the command again makes it.
    rmSync(app, { recursive: true, force: true })
    renameSync(work, app)
    return { ...(browser && { browser }) }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

/** The Mac's own list of apps, which Finder, Spotlight and the Dock go by: `-f` adds this one afresh, `-u` takes it out. */
const register = (how: '-f' | '-u', app: string) => { spawnSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', [how, app]) }

/** Removes the app this command made, after `forget` has taken it off the Mac's list; true when there was one. */
export function removeMacApp(app: string = macAppPath(), forget: (app: string) => void = app => register('-u', app)): boolean {
  if (!ours(app)) return false
  forget(app)
  rmSync(app, { recursive: true, force: true })
  return true
}

export async function macApp(stateDir: string, say: (line: string) => void = console.log): Promise<boolean> {
  if (process.platform !== 'darwin') { say('`hydra web app` puts a Hydra app in ~/Applications on a Mac, and this is not a Mac.'); return false }
  // The name docs/web.md gives: a browser keeps what it stores apart for each name.
  const url = `http://localhost:${webPorts().local}/`, app = macAppPath()
  let made: Made
  try { made = makeMacApp(readLook(stateDir), url, app, swiftCompiler()) } catch (err) { say(err instanceof Error ? err.message : String(err)); return false }
  register('-f', app)
  say(`Made ${app}. Open it from Spotlight, or drag it to the Dock. If it was open, quit it and open it again.`)
  if (made.browser) say(`Its window will be a browser's, under the browser's icon: ${made.browser}.`)
  say('Run this again after a new icon in the web app\'s settings, or a new HYDRA_WEB_PORT.')
  if (!await fetch(url, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)) say(`Nothing answers at ${url} yet: start it with \`hydra up web\`.`)
  return true
}
