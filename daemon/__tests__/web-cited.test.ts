// A file a session names in chat: what may be read, and that a name is never a guess.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { citedReader, readCited, resolve, type Folders } from '../../app/web-cited.js'
import { connectHost } from '../../cli/host-connect.js'
import { HostUnreachableError } from '../../infra/host/errors.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { pullPlainFile } from '../../infra/host/pull-file.js'
import { WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import { CITED_NOT_FOUND, MAX_CITED_BYTES, type Host, type HostName, type PullRequest } from '../../shared/host-protocol.js'
import { citedIn } from '../../shared/cited.js'
import type { ChatMessage } from '../../shared/chat-entry.js'

const top = realpathSync(mkdtempSync(join(tmpdir(), 'hydra-cited-')))
const launch = join(top, 'launch'), repo = join(launch, 'app'), other = join(launch, 'other'), outside = join(top, 'outside'), farState = join(top, 'far-state')
const put = (path: string, text: string | Uint8Array) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
for (const dir of [repo, other, outside, farState]) { mkdirSync(dir, { recursive: true }); execFileSync('git', ['init', '-q', dir]) }
put(join(repo, 'web/chat.ts'), 'one\ntwo\n')
put(join(repo, 'web/both.ts'), 'a')
put(join(other, 'web/both.ts'), 'b')
put(join(outside, 'far.ts'), 'far')
put(join(repo, 'ignored.ts'), 'x')
put(join(repo, '.env'), 'x')
put(join(repo, '.conf/x.ts'), 'x')
put(join(repo, 'credentials.json'), '{}')
put(join(repo, 'server.pem'), 'x')
put(join(repo, 'notes.md'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc')
put(join(repo, 'big.txt'), 'x'.repeat(MAX_CITED_BYTES + 1))
put(join(repo, 'blob.txt'), new Uint8Array([0xff, 0xfe, 0, 1]))
symlinkSync(join(outside, 'far.ts'), join(repo, 'link.ts'))
symlinkSync(outside, join(repo, 'linked'))
symlinkSync(join(repo, '.env'), join(repo, 'env.ts'))
linkSync(join(outside, 'far.ts'), join(repo, 'hard.ts'))
execFileSync('mkfifo', [join(repo, 'pipe.ts')])
put(join(launch, 'loose.ts'), 'in no repository')
// A project in a hidden folder, one the outer project ignores, a file refused where another of its name is not, and a config that runs.
const hidden = join(launch, '.aws'), nested = join(repo, 'vendor')
for (const dir of [hidden, nested]) { mkdirSync(dir, { recursive: true }); mkdirSync(join(dir, '.git/objects'), { recursive: true }); mkdirSync(join(dir, '.git/refs')); writeFileSync(join(dir, '.git/HEAD'), 'ref: refs/heads/main\n') }
put(join(hidden, 'conf.json'), '{}')
put(join(nested, 'lib.ts'), 'x')
put(join(repo, '.gitignore'), 'ignored.ts\nvendor/\n/settings.toml\n*.csv\n')
put(join(repo, 'settings.toml'), 'mine')
put(join(repo, 'examples/settings.toml'), 'theirs')
for (const name of ['client_secret.json', 'token.json', 'app.secrets.toml', 'secrets_prod.yaml']) put(join(repo, name), 'x')
put(join(repo, 'tokens.css'), 'x')
const ran = join(top, 'ran')
put(join(other, 'run.sh'), `#!/bin/sh\ntouch ${ran}\n`)
chmodSync(join(other, 'run.sh'), 0o755)
writeFileSync(join(other, '.git/config'), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${join(other, 'run.sh')}\n`)
const partial = join(launch, 'partial')
put(join(partial, 'm.ts'), 'x')
execFileSync('git', ['init', '-q', partial])
execFileSync('git', ['-C', partial, 'update-index', '--add', '--cacheinfo', `100644,${'1'.repeat(40)},.gitignore`])
execFileSync('git', ['-C', partial, 'update-index', '--skip-worktree', '.gitignore'])
writeFileSync(join(partial, '.git/config'), `[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor = true\n\turl = ext::${join(other, 'run.sh')}\n[protocol "ext"]\n\tallow = always\n`)
put(join(repo, 'data/a.csv'), '1')
mkdirSync(join(repo, 'data/.git/objects'), { recursive: true }); mkdirSync(join(repo, 'data/.git/refs')); writeFileSync(join(repo, 'data/.git/HEAD'), 'ref: refs/heads/main\n')
afterAll(() => rmSync(top, { recursive: true, force: true }))

const folders: Folders = { worktrees: [], launches: [launch] }

// Guards: a message getting a file read that is outside the session's folders, secret, ignored, or not a plain text file.
test('only a plain text file of a project in the session\'s folders is read', async () => {
  expect(await readCited(join(repo, 'web/chat.ts'), [launch])).toEqual({ text: 'one\ntwo\n', path: join(repo, 'web/chat.ts'), name: 'app/web/chat.ts' })
  for (const bad of ['link.ts', 'linked/far.ts', 'env.ts', 'hard.ts', 'pipe.ts', 'ignored.ts', '.env', '.conf/x.ts', '.git/config', 'credentials.json', 'server.pem', 'notes.md', 'big.txt', 'blob.txt', 'web', 'none.ts', '../../outside/far.ts', '../loose.ts'])
    expect([bad, 'refused' in await readCited(`${repo}/${bad}`, [launch])]).toEqual([bad, true])
  // A folder as wide as the disk is no folder of a session's.
  expect('refused' in await readCited(join(outside, 'far.ts'), ['/'])).toBe(true)
})

// Guards: the wrong repository's file shown as the one the session meant.
test('a name leads to one file or to none', async () => {
  const found = async (words: string, from = folders) => (await resolve(citedIn(words), from))[0]
  expect(await found('`web/chat.ts`')).toBe(join(repo, 'web/chat.ts'))
  expect(await found('`chat.ts:2`')).toBe(join(repo, 'web/chat.ts'))
  expect(await found('`app/web/both.ts`')).toBe(join(repo, 'web/both.ts'))
  expect(await found('`web/both.ts`')).toBeUndefined()
  // The session's own worktree says which it meant.
  expect(await found('`web/both.ts`', { worktrees: [other], launches: [launch] })).toBe(join(other, 'web/both.ts'))
  for (const out of [`\`${join(outside, 'far.ts')}\``, '`far.ts`', '`~/nothing.ts`']) expect(await found(out)).toBeUndefined()
})

// Guards: a path from the browser, or from words the session did not write.
test('the browser names a message and a place in it, and only the session\'s own words count', async () => {
  const said = (id: string, who: 'session' | 'operator', text: string): ChatMessage => ({ id, at: '2026-01-01T00:00:00Z', from: { who }, text, files: [] })
  const reader = citedReader({ messages: () => [said('1', 'session', 'See `web/chat.ts:2` and `none.ts`.\n```\n`web/both.ts`\n```'), said('2', 'operator', '`web/chat.ts`')], folders: () => [{ host: 'local' as HostName, folders }] })
  expect(await reader.list('t', 0)).toEqual({ open: { 1: ['web/chat.ts:2'] } })
  expect((await reader.list('t', 0)).open['2']).toBeUndefined()
  expect(await reader.file('t', '1', 0, false)).toEqual({ name: 'app/web/chat.ts', line: 2, text: 'one\ntwo\n' })
  expect(await reader.file('t', '1', 0, true)).toMatchObject({ cursor: `cursor://file${join(repo, 'web/chat.ts')}:2` })
  for (const [message, n] of [['2', 0], ['1', 5], ['none', 0], ['1', 1]] as const) expect('refused' in await reader.file('t', message, n, true)).toBe(true)
})

// Guards: a repository's config running a program in the daemon; a way round the hidden-file, ignore and secret rules; and another file
// shown for the one that is refused.
test('a repository\'s own settings are not used, and nothing gets round what is not shown', async () => {
  for (const words of ['`run.sh`', '`nothing.ts`']) await resolve(citedIn(words), folders)
  await readCited(join(other, 'web/both.ts'), [launch])
  await readCited(join(partial, 'm.ts'), [launch])
  expect(existsSync(ran)).toBe(false)
  for (const bad of ['.aws/conf.json', 'app/vendor/lib.ts', 'app/client_secret.json', 'app/token.json', 'app/app.secrets.toml', 'app/secrets_prod.yaml', 'app/data/a.csv'])
    expect([bad, 'refused' in await readCited(join(launch, bad), [launch])]).toEqual([bad, true])
  expect('text' in await readCited(join(repo, 'tokens.css'), [launch])).toBe(true)
  // A session's own worktree is its folder, whatever the project around it ignores.
  expect('text' in await readCited(join(nested, 'lib.ts'), [nested])).toBe(true)
  for (const words of ['`conf.json`', '`settings.toml`']) expect((await resolve(citedIn(words), folders))[0]).toBeUndefined()
})

// Guards: pullPlainFile hanging on a FIFO, or remote cited_resolve/cited_read leaking secrets, <farStateDir>, or cursor:// links over WSS.
test('pullPlainFile refuses a real FIFO without hanging and remote cited Preview resolves/reads over WSS without cursor links', async () => {
  const daemonState = join(top, 'daemon-state')
  mkdirSync(daemonState, { recursive: true })
  put(join(farState, 'notes.txt'), 'state-secret')
  const fifoRes = pullPlainFile(join(repo, 'pipe.ts'), 1024, farState)
  expect(fifoRes.ok).toBe(false)
  expect('reason' in fifoRes && fifoRes.reason).toContain('not a regular file')

  const REMOTE = 'mini-cited' as HostName
  const TOKEN = 'cited-wss-token'
  const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI_CITED'
  let ready!: () => void
  const connected = new Promise<void>(r => { ready = r })
  const wsHost = new WsHost({ config: { name: REMOTE, tokenEnv: TOKEN_ENV }, daemonId: 'cited-daemon-1' })
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' },
    hosts: [wsHost],
    stateDir: daemonState,
    daemonId: 'cited-daemon-1',
    resolveToken: env => (env === TOKEN_ENV ? TOKEN : undefined),
    onBridgeOpen: () => {},
    onHostConnected: () => ready(),
    log: () => {},
  })
  const worker = connectHost({
    url: `ws://127.0.0.1:${hub.port}/ws`,
    host: REMOTE,
    stateDir: farState,
    tokenEnv: TOKEN_ENV,
    env: { [TOKEN_ENV]: TOKEN, PATH: process.env.PATH },
    localHost: new LocalHost({ stateDir: farState }),
    statusTickMs: 60_000,
    log: () => {},
  })
  try {
    await connected
    // Track how many cited_resolve RPCs fire (must be a single batch RPC for multiple citations).
    let resolveCalls = 0
    const origPull = wsHost.pull.bind(wsHost)
    wsHost.pull = (req => {
      if (req.kind === 'cited_resolve') resolveCalls++
      return origPull(req)
    }) as typeof wsHost.pull

    const said = (id: string, text: string): ChatMessage => ({ id, at: '2026-01-01T00:00:00Z', from: { who: 'session' }, text, files: [] })
    const reader = citedReader({
      messages: () => [said('1', 'Check `web/chat.ts:2`, `ignored.ts`, `credentials.json`, and `tokens.css`.')],
      folders: () => [{ host: REMOTE, folders }],
      hostFor: () => wsHost,
      localHostName: 'local' as HostName,
    })

    const listed = await reader.list('t-remote', 1_000)
    expect(resolveCalls).toBe(1)
    expect(listed).toEqual({ open: { 1: ['web/chat.ts:2', 'tokens.css'] } })

    const opened = await reader.file('t-remote', '1', 0, true)
    expect(opened).toEqual({ name: 'app/web/chat.ts', line: 2, text: 'one\ntwo\n' })
    expect('cursor' in opened).toBe(false)

    // Secrets, ignored files, and <farStateDir> files are refused on the far host.
    for (const n of [1, 2]) {
      const denied = await reader.file('t-remote', '1', n, true)
      expect('refused' in denied).toBe(true)
    }
    // `notes.txt` is non-hidden, non-secret, nlink=1 in a git-initialized farState, so only stateDir denial blocks it.
    const stateDenied = await wsHost.pull({ kind: 'cited_read', folders: { worktrees: [farState], launches: [] }, path: 'notes.txt' })
    expect(stateDenied.ok).toBe(false)
    expect(await readCited(join(farState, 'notes.txt'), [farState], farState)).toEqual({ refused: 'hydra does not show this file' })
  } finally {
    worker.stop()
    hub.stop()
  }
})

/** A chat that names `paths`, whose sessions are on hosts `a` (this computer) and `b`; `answer` is what each pull gets. */
function twoHosts(paths: string[], answer: (host: string, req: PullRequest) => unknown) {
  const pulls: string[] = []
  const reader = citedReader({
    // A message names at most 40 files.
    messages: () => Array.from({ length: Math.ceil(paths.length / 40) }, (_, i) => ({ id: `${i + 1}`, at: '2026-01-01T00:00:00Z', from: { who: 'session' }, text: paths.slice(i * 40, i * 40 + 40).map(p => `\`${p}\``).join(' '), files: [] })),
    folders: () => ['a', 'b'].map(host => ({ host: host as HostName, folders: { worktrees: ['/w'], launches: [] } })),
    hostFor: host => ({ pull: async (req: PullRequest) => { pulls.push(host); return answer(host, req) } }) as unknown as Host,
    localHostName: 'a' as HostName,
  })
  return { reader, pulls }
}
const hit = (host: string) => ({ ok: true, name: 'r/x.ts', text: host, path: '/w/x.ts' })
const no = (reason?: string) => ({ ok: false, kind: reason ? 'refused' : 'not_found', reason: reason ?? 'nothing by that name (an older wording)' })

// Guards: every batch of names waiting out the timeout of a host that is not answering.
test('a host that does not answer is asked once, and the other host still is', async () => {
  const paths = Array.from({ length: 201 }, (_, i) => `f${i}.ts`)
  const { reader, pulls } = twoHosts(paths, (host, req) => {
    if (host === 'a') throw new HostUnreachableError('a')
    return { ok: true, resolved: (req as { paths: string[] }).paths.map(() => '/w/x') }
  })
  expect(Object.values((await reader.list('t', 0)).open).flat()).toHaveLength(201)
  expect(pulls).toEqual(['a', 'b', 'b'])
})

// Guards: one host's file shown, with a Cursor link to it, where the session may have meant the other's.
test('a relative name two hosts have is refused and not offered; a full path is the first host\'s', async () => {
  const both = (host: string, req: PullRequest) => req.kind === 'cited_resolve' ? { ok: true, resolved: req.paths.map(() => '/w/x.ts') } : hit(host)
  const rel = twoHosts(['x.ts'], both)
  expect(await rel.reader.file('t', '1', 0, true)).toEqual({ refused: CITED_NOT_FOUND })
  expect(await rel.reader.list('t', 0)).toEqual({ open: { 1: [] } })
  const full = twoHosts(['/w/x.ts'], both)
  expect(await full.reader.file('t', '1', 0, true)).toMatchObject({ text: 'a', cursor: 'cursor://file/w/x.ts' })
  expect(full.pulls).toEqual(['a'])
  const second = twoHosts(['x.ts'], host => host === 'b' ? hit(host) : no())
  expect(await second.reader.file('t', '1', 0, true)).toEqual({ name: 'r/x.ts', text: 'b' })
})

// Guards: "it was not found" from one host hiding why the other would not show the file, or that it did not answer.
test('the refusal shown is the one that says most', async () => {
  const refusal = async (a: () => unknown, b: () => unknown) => (await twoHosts(['x.ts'], host => host === 'a' ? a() : b()).reader.file('t', '1', 0, true) as { refused: string }).refused
  const silent = () => { throw new HostUnreachableError('h') }
  expect(await refusal(() => no('it is too large to show'), () => no())).toBe('it is too large to show')
  expect(await refusal(silent, () => no())).toBe('host is unreachable')
  expect(await refusal(silent, () => no('git ignores it'))).toBe('git ignores it')
})

// Guards: a host answering "not found" for a file it has and will not show, so the reason never reaches the person.
test('a host says why it does not show a file that is there, and not found for a guess', async () => {
  const local = new LocalHost({ stateDir: farState })
  const read = (path: string) => local.pull({ kind: 'cited_read', folders, path })
  for (const [path, reason] of [['app/big.txt', 'it is too large to show'], ['app/credentials.json', 'its name says it holds a secret'], ['app/ignored.ts', 'git ignores it']] as const)
    expect(await read(path)).toEqual({ ok: false, kind: 'refused', reason })
  for (const path of ['app/none.ts', 'web/both.ts']) expect(await read(path)).toEqual({ ok: false, kind: 'not_found', reason: CITED_NOT_FOUND })
  const { reader } = twoHosts(['app/big.txt'], host => { if (host === 'b') throw new HostUnreachableError('b'); return read('app/big.txt') })
  expect(await reader.file('t', '1', 0, true)).toEqual({ refused: 'it is too large to show' })
})

// Guards: one file deleted while it is read failing every name asked about with it.
test('a file deleted while it is read is a refusal, not a throw', async () => {
  const path = join(repo, 'web/chat.ts'), real = fs.statSync
  const spy = spyOn(fs, 'statSync').mockImplementation(((p: string, o: never) => {
    if (p === path) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return real(p, o)
  }) as never)
  try {
    expect(await readCited(path, [launch])).toEqual({ refused: 'it changed while it was being read' })
    expect(await resolve(citedIn('`web/chat.ts` `tokens.css`'), folders)).toEqual([undefined, join(repo, 'tokens.css')])
  } finally { spy.mockRestore() }
})
