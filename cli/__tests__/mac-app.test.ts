import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BUILT_IN_ICONS } from '../../shared/web-look.js'
import { macAppPath, makeMacApp, removeMacApp, swiftCompiler } from '../mac-app.js'

const root = mkdtempSync(join(tmpdir(), 'hydra-app-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const BRAND = join(import.meta.dir, '../../brand/icons'), URL = 'http://127.0.0.1:4999/'
const none = { icon: () => undefined }
let app: string
beforeEach(() => { app = macAppPath(mkdtempSync(join(root, 'home-'))) })
const icns = () => readFileSync(join(app, 'Contents/Resources/Hydra.icns'))

describe('the Hydra app on a Mac', () => {
  // Guards: an app with another variant's icon, or one that keeps the old icon when the command is run again.
  test('wears the built-in icon in use, and a new one when made again', () => {
    for (const builtIn of BUILT_IN_ICONS) {
      makeMacApp({ builtIn, ...none }, URL, app, undefined)
      expect(icns().equals(readFileSync(join(BRAND, builtIn, 'macos/Hydra.icns')))).toBe(true)
    }
    expect(statSync(join(app, 'Contents/MacOS/Hydra')).mode & 0o111).toBe(0o111)
    // Nothing half made is left beside it.
    expect(readdirSync(join(app, '..'))).toEqual(['Hydra.app'])
  })

  // Guards: someone's own app of the same name replaced or deleted.
  test('leaves another app called Hydra alone', () => {
    mkdirSync(join(app, 'Contents'), { recursive: true })
    writeFileSync(join(app, 'Contents/Info.plist'), '<string>com.example.hydra</string>')
    expect(() => makeMacApp({ builtIn: 'minimal', ...none }, URL, app, undefined)).toThrow('is another app')
    const forgot: string[] = []
    expect([removeMacApp(app, a => forgot.push(a)), readFileSync(join(app, 'Contents/Info.plist'), 'utf8'), forgot]).toEqual([false, '<string>com.example.hydra</string>', []])
  })

  test('is removed when it is ours, once', () => {
    makeMacApp({ builtIn: 'minimal', ...none }, URL, app, undefined)
    // Taken off the Mac's list while it is still there to be named. The list here is a stand-in: the real one is this Mac's.
    const forgot: [string, boolean][] = [], remove = () => removeMacApp(app, a => forgot.push([a, existsSync(a)]))
    expect([remove(), existsSync(app), remove(), forgot]).toEqual([true, false, false, [[app, true]]])
  })

  // Guards: no window where the first browser is missing, two windows where several are there, and nothing at all with none of them.
  test.each([['com.google.Chrome com.brave.Browser', 'com.google.Chrome'], ['com.brave.Browser', 'com.brave.Browser'], ['', undefined]])('opens one window, with %p installed', (installed, opens) => {
    makeMacApp({ builtIn: 'minimal', ...none }, URL, app, undefined)
    const said = join(app, 'said'), open = join(app, 'open')
    writeFileSync(open, `#!/bin/sh\nif [ "$2" = -b ]; then case " ${installed} " in *" $3 "*) ;; *) exit 1;; esac; fi\nprintf '%s\\n' "$*" >> '${said}'\n`)
    chmodSync(open, 0o755)
    const script = readFileSync(join(app, 'Contents/MacOS/Hydra'), 'utf8').replaceAll('/usr/bin/open', `'${open}'`)
    expect(spawnSync('/bin/sh', ['-c', script]).status).toBe(0)
    expect(readFileSync(said, 'utf8')).toBe(opens ? `-n -b ${opens} --args --app=${URL}\n` : `${URL}\n`)
  })

  // Guards: a picture that went between two reads failing the command, where the web app shows the default.
  test('wears the default icon when the uploaded picture is gone', () => {
    makeMacApp({ builtIn: null, ...none }, URL, app, undefined)
    expect(icns().equals(readFileSync(join(BRAND, 'minimal/macos/Hydra.icns')))).toBe(true)
  })

  // sips and plutil are the Mac's own.
  test.if(process.platform === 'darwin')('wears an uploaded picture, keeps the old app when that fails, and is a well-formed bundle', () => {
    const png = readFileSync(join(BRAND, 'sculptural/web/icon-512.png'))
    makeMacApp({ builtIn: null, icon: () => png }, URL, app, undefined)
    const made = icns()
    expect(made.subarray(0, 4).toString()).toBe('icns')
    expect(spawnSync('/usr/bin/plutil', ['-lint', join(app, 'Contents/Info.plist')]).status).toBe(0)
    expect(() => makeMacApp({ builtIn: null, icon: () => Buffer.from('not a picture') }, URL, app, undefined)).toThrow('could not make its icon')
    expect([icns().equals(made), readdirSync(join(app, '..'))]).toEqual([true, ['Hydra.app']])
  })

  // Guards: a Mac whose compiler is broken left with no app, or not told its window is the browser's.
  test('is the browser version, and says why, where the compiler refuses', () => {
    expect(makeMacApp({ builtIn: 'minimal', ...none }, URL, app, '/usr/bin/false').browser).toBe('the Swift compiler refused it: exit code 1')
    expect(readFileSync(join(app, 'Contents/MacOS/Hydra'), 'utf8')).toStartWith('#!/bin/sh')
  })

  // Guards: the compiler's whole output, thousands of lines, put in one sentence of what the command says.
  test('gives only the first error where the compiler gives many', () => {
    const swiftc = join(app, '../../swiftc')
    writeFileSync(swiftc, `#!/bin/sh\ncat >&2 <<'END'\n77 |   func a(withError error: Error) {\n/a b/mac-app.swift:58:3: error: the first\n58 | code\n/a b/mac-app.swift:60:3: error: the second\nEND\nexit 1\n`)
    chmodSync(swiftc, 0o755)
    expect(makeMacApp({ builtIn: 'minimal', ...none }, URL, app, swiftc).browser).toBe('the Swift compiler refused it: /a b/mac-app.swift:58:3: error: the first')
  })

  // Guards: Swift that no longer compiles, or a bundle macOS would not trust with a microphone answer.
  test.if(process.platform === 'darwin' && !!swiftCompiler())('is a signed program of its own', () => {
    expect(makeMacApp({ builtIn: 'minimal', ...none }, URL, app, swiftCompiler())).toEqual({})
    expect(spawnSync('/usr/bin/codesign', ['--verify', '--strict', app]).status).toBe(0)
    expect(spawnSync('/usr/bin/plutil', ['-extract', 'HydraAddress', 'raw', join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).stdout.trim()).toBe(URL)
  }, 60_000)

  // Guards: another site drawn in hydra's window, a link that opens nothing, a preview gone blank, and an address that starts some other app.
  // On a Mac only, as the window is: the first Swift compile on CI's Linux runs past a minute.
  const swiftc = process.platform === 'darwin' ? swiftCompiler() : undefined
  test.if(!!swiftc)('sends each address to the window, outside it or nowhere', () => {
    const check = join(root, 'check')
    const built = spawnSync(swiftc!, ['-D', 'CHECK', join(import.meta.dir, '../mac-app.swift'), '-o', check], { encoding: 'utf8' })
    expect(built.stderr).not.toContain('error:')
    const cases = [
      ['page', `${URL}#/home`, 'here'], ['page', 'about:blank', 'here'], ['page', 'https://example.com/', 'outside'], ['page', 'http://127.0.0.1:5000/', 'outside'],
      ['page', 'http://127.0.0.1.example.com:4999/', 'outside'], ['page', 'file:///etc/hosts', 'nowhere'], ['page', 'javascript:1', 'nowhere'],
      ['link', `${URL}#/home`, 'here'], ['link', 'https://example.com/', 'outside'], ['link', 'slack://open', 'nowhere'],
      ['link', 'cursor://file/Users/a/b.ts:3', 'outside'], ['link', 'cursor://file.evil/a', 'nowhere'], ['link', 'cursor://anysphere.cursor-deeplink/a', 'nowhere'], ['link', 'cursor://', 'nowhere'],
      ...['page', 'window', 'frame'].map(asked => [asked, 'cursor://file/Users/a/b.ts:3', 'nowhere']),
      ['window', 'https://example.com/', 'outside'], ['window', 'mailto:a@example.com', 'outside'], ['window', `${URL}api/x`, 'outside'], ['window', 'slack://open', 'nowhere'], ['window', 'file:///etc/hosts', 'nowhere'],
      ['frame', `${URL}preview/a/b/0`, 'here'], ['frame', 'https://other.example.ts.net/preview/a/b/0', 'here'], ['frame', 'blob:null/1', 'here'], ['frame', 'about:srcdoc', 'here'], ['frame', 'slack://open', 'nowhere'],
    ]
    const said = spawnSync(check, [URL, ...cases.flatMap(([asked, url]) => [asked!, url!])], { encoding: 'utf8' }).stdout.trim().split('\n')
    expect(cases.map(([asked, url], i) => [asked, url, said[i]])).toEqual(cases as never)
  }, 60_000)
})
