import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { liveSettings, webSettings } from '../../app/web-settings.js'
import { systemEnv } from '../../infra/load-env.js'
import { changeComputers, writeSpawnModel } from '../../infra/web-settings.js'

const dir = mkdtempSync(join(tmpdir(), 'hydra-settings-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const env = systemEnv([], dir, 'web')
const toml = join(dir, 'hydra.toml')
const HEAD = `# mine
operator = "sam"
[people.sam]
addresses = ["web:sam"]
[gateways.web]
tailscale_login = "sam@example.com"   # me
tailscale_devices = ["100.1.1.1"]
`
const add = (name: string, address = 'https://mini.tail1.ts.net') => changeComputers(dir, env, { add: { name, address } })
const read = () => readFileSync(toml, 'utf8')
const web = () => (Bun.TOML.parse(read()) as any).gateways.web

describe('changing the computers', () => {
  // Guards: a hand-written comment or setting lost, whichever way the file holds the computers.
  test.each([
    ['', ''],
    ['', '\n[gateways.web.hydras]   # others\nold = "https://old.tail1.ts.net"  # keep\n'],
    ['hydras = { old = "https://old.tail1.ts.net" }\n', ''],
    ['hydras = {}\n', ''],
  ])('adds and removes and keeps the rest: %j %j', (inline, table) => {
    writeFileSync(toml, HEAD + inline + table)
    expect(add('Mac mini')).toBeUndefined()
    expect(web().hydras['Mac mini']).toBe('https://mini.tail1.ts.net')
    expect(changeComputers(dir, env, { remove: 'https://mini.tail1.ts.net' })).toBeUndefined()
    expect(web().hydras?.['Mac mini']).toBeUndefined()
    for (const line of (HEAD + table).split('\n').filter(Boolean)) expect(read()).toContain(line)
    expect(web().tailscale_devices).toEqual(['100.1.1.1'])
  })

  // Guards: a computer typed with a slash that can't be removed; a comment eating the live line or being rewritten.
  test.each([
    ['a pasted slash', '\n[gateways.web.hydras]\nmini = "https://mini.tail1.ts.net/"\n', '\n[gateways.web.hydras]\n'],
    ['a commented twin', '\n[gateways.web.hydras]\n# mini = "https://old.tail1.ts.net"\nmini = "https://mini.tail1.ts.net" # keep\n', '\n[gateways.web.hydras]\n# mini = "https://old.tail1.ts.net"\n# keep\n'],
    ['a comma in a comment', '\n[gateways.web.hydras]\n# was, mini = "https://old.tail1.ts.net"\nmini = "https://mini.tail1.ts.net"\n', '\n[gateways.web.hydras]\n# was, mini = "https://old.tail1.ts.net"\n'],
    ['last of an inline table', 'hydras = { a = "https://a.tail1.ts.net", mini = "https://mini.tail1.ts.net" }\n', 'hydras = { a = "https://a.tail1.ts.net" }\n'],
  ])('removes with %s', (_, before, after) => {
    writeFileSync(toml, HEAD + before)
    expect(changeComputers(dir, env, { remove: 'https://mini.tail1.ts.net' })).toBeUndefined()
    expect(read()).toBe(HEAD + after)
  })

  // Guards: an add tidying commas somewhere else in the file.
  test('adds to an inline table and touches nothing else', () => {
    writeFileSync(toml, `# shape: { a = 1, }\n${HEAD}hydras = {}\n`)
    expect(add('mini')).toBeUndefined()
    expect(read()).toBe(`# shape: { a = 1, }\n${HEAD}hydras = { "mini" = "https://mini.tail1.ts.net" }\n`)
  })

  // Guards: a refused change still writing, and text from the request becoming TOML of its own.
  test.each([
    ['evil"\ntailscale_devices = ["6.6.6.6"]\n#', 'https://mini.tail1.ts.net'],
    ['mini', 'https://mini.tail1.ts.net"\ntailscale_devices = ["6.6.6.6"]\n#'],
    ['mini', 'https://example.com'],
    ['Home', 'https://mini.tail1.ts.net'],
  ])('refuses %j %j and leaves the file', (name, address) => {
    writeFileSync(toml, HEAD)
    expect(add(name, address)).toBeString()
    expect(read()).toBe(HEAD)
  })
})

describe('the requests', () => {
  const changed: unknown[] = [], models: string[] = []
  const handle = webSettings({}, async () => undefined, { ...liveSettings, change: c => void changed.push(c), setModel: m => void models.push(m) })
  const post = (path: string, body: object, from?: string) => handle(`POST /api/settings/${path}`, new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) }), from)

  // Guards: a field a request should not carry reaching the writer, and another hydra's page changing who this one shows.
  test('takes only what each change is made of', async () => {
    await post('computers', { add: { name: 'a', address: 'b', pages: ['x'] }, tailscale_devices: ['6.6.6.6'] })
    expect(changed).toEqual([{ add: { name: 'a', address: 'b' } }])
    expect((await post('computers', { remove: 'b' }, 'https://other.ts.net'))!.status).toBe(403)
    expect((await post('model', { model: 'opus\nSLACK_BOT_TOKEN=x' }))!.status).toBe(400)
    expect(await post('devices', { devices: ['6.6.6.6'] })).toBeUndefined()
    expect([changed.length, models]).toEqual([1, []])
  })
})

// Guards: the .env's tokens lost or readable by others when the model line changes.
test('replaces only the model line', () => {
  const path = join(dir, '.env')
  writeFileSync(path, 'TOKEN=abc\nexport HYDRA_MODEL=opus\nOTHER=1', { mode: 0o600 })
  writeSpawnModel(path, 'sonnet')
  expect(readFileSync(path, 'utf8')).toBe('TOKEN=abc\nHYDRA_MODEL=sonnet\nOTHER=1')
  writeFileSync(path, 'TOKEN=abc')
  writeSpawnModel(path, 'sonnet')
  expect(readFileSync(path, 'utf8')).toBe('TOKEN=abc\nHYDRA_MODEL=sonnet\n')
})
