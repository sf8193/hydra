import { describe, test, expect, afterEach } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { accessStep, applyMigrate, bootRefusal, finishMigrate, planMigrate, specialistsStep, type MigrateInput } from '../../infra/migrate.js'
import { appendOnly, mergeDocs, toToml } from '../toml-doc.js'
import { loadHydraConfig } from '../load.js'
import type { LoadEnv } from '../types.js'
import { testLoadEnv } from './load-env.js'

const env: LoadEnv = testLoadEnv({ home: '/home/op', sessionNames: ['spark'] })
let dir: string
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

function state(files: Record<string, unknown>): MigrateInput {
  dir = mkdtempSync(join(tmpdir(), 'hydra-migrate-'))
  for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, f), typeof v === 'string' ? v : JSON.stringify(v, null, 2))
  return { stateDir: dir, env, spawnCwd: '/home/op/work', platform: 'discord' }
}
const read = (f: string) => readFileSync(join(dir, f), 'utf8')

const ACCESS = { dmPolicy: 'pairing', allowFrom: ['100000000000000001', '100000000000000002'], groups: { '300': { requireMention: true, allowFrom: [] } }, pending: {} }
const SPECIALISTS = {
  ops: { threadId: '900', channel: '555', kickoffFile: '/home/op/ops.md', kickoff: 'ignored', model: 'claude-m1', idle: '4h', updatedAt: 7 },
  desk: { channel: '556', kickoff: 'be the desk' },
  '123': { channel: '557', kickoff: 'all digits' },
}

describe('hydra migrate --operator: a fresh install says who it is', () => {
  test('with nothing to migrate it writes a hydra.toml naming the operator, which loads and governs', () => {
    const plan = planMigrate({ ...state({}), operator: ' 100000000000000009 ' })
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    const loaded = loadHydraConfig(plan.text, env)
    if (!loaded.ok) throw new Error('the fresh hydra.toml must load')
    expect(loaded.config.operator).toBe('operator')
    expect(loaded.config.people.operator.addresses).toEqual(['discord:100000000000000009'])
    applyMigrate(dir, plan)
    expect(read('hydra.toml')).toBe(plan.text)
    expect(planMigrate({ ...state({}), operator: '1' }).ok).toBe(true)
  })
  test('for Slack the address is a slack: one, and a Discord-style number is refused', () => {
    const plan = planMigrate({ ...state({}), platform: 'slack', operator: 'U123ABC' })
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.text).toContain('addresses = ["slack:U123ABC"]')
    expect(planMigrate({ ...state({}), platform: 'slack', operator: '12345' })).toMatchObject({ ok: false, errors: [expect.stringContaining('isn\'t a slack user id')] })
  })
  test('without --operator the refusal says how to give one', () => {
    expect(planMigrate(state({}))).toMatchObject({ ok: false, errors: [expect.stringContaining('hydra migrate discord --operator <your discord user id>')] })
  })
  test('an install that already has an operator refuses --operator, writing nothing', () => {
    expect(planMigrate({ ...state({ 'access.json': ACCESS }), operator: '42' })).toMatchObject({ ok: false, errors: [expect.stringContaining('already names an operator')] })
    expect(planMigrate({ ...state({ 'hydra.toml': 'operator = "me"\n[people.me]\naddresses = ["discord:7"]\n', 'specialists.json': SPECIALISTS }), operator: '42' })).toMatchObject({ ok: false, errors: [expect.stringContaining('already names an operator')] })
  })
  test('an operator that is not a user id is refused', () => {
    expect(planMigrate({ ...state({}), operator: 'not an id' })).toMatchObject({ ok: false, errors: [expect.stringContaining('isn\'t a discord user id')] })
  })
})

describe('hydra migrate', () => {
  test('access.json and specialists.json become one hydra.toml that loads, with pointers and backups', () => {
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    const plan = planMigrate(input)
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    const loaded = loadHydraConfig(plan.text, env)
    if (!loaded.ok) throw new Error('migrated text must load')
    expect(loaded.config.operator).toBe('operator')
    expect(loaded.config.people.operator.addresses).toEqual(['discord:100000000000000001'])
    expect(loaded.config.people['person-2'].addresses).toEqual(['discord:100000000000000002'])
    expect(loaded.config.specialists.ops).toMatchObject({ workdir: '/home/op/work', kickoffFile: '/home/op/ops.md', model: 'claude-m1', idleMs: 4 * 3_600_000, homePlace: '555' })
    expect(loaded.config.specialists.ops.kickoff).toBeUndefined()
    expect(loaded.config.specialists.desk).toMatchObject({ kickoff: 'be the desk', homePlace: '556' })
    expect(Object.keys(loaded.config.specialists)).toEqual(['ops', 'desk'])
    expect(plan.notes.join('\n')).toContain('discord:100000000000000002 (now people.person-2) was in allowFrom but isn\'t the operator')
    expect(plan.notes.join('\n')).toContain('specialist "123" left out')

    applyMigrate(dir, plan)
    expect(read('hydra.toml')).toBe(plan.text)
    expect(existsSync(join(dir, 'specialists.json'))).toBe(false)
    expect(JSON.parse(read('specialists.json.migrated'))).toEqual(SPECIALISTS)
    expect(JSON.parse(read('specialist-threads.json'))).toEqual({ ops: { threadId: '900', updatedAt: 7 } })
    // access.json is retired whole: the original is kept, and its group is now an admitted channel.
    expect(existsSync(join(dir, 'access.json'))).toBe(false)
    expect(JSON.parse(read('access.json.migrated'))).toEqual(ACCESS)
    expect(loaded.config.channels?.['discord:300']).toEqual({ access: { mention: true, allow: 'anyone' } })
    // Run again: it refuses, hydra.toml is written once.
    const again = planMigrate(input)
    expect(again.ok).toBe(false)
  })

  test('refuses, writing nothing, when a step refuses (slack-watch.json unreadable), or there is nothing to do', () => {
    expect(planMigrate(state({ 'slack-watch.json': '{ nope', 'specialists.json': SPECIALISTS }))).toMatchObject({ ok: false, errors: [expect.stringContaining('slack-watch.json')] })
    expect(planMigrate(state({ 'access.json': { allowFrom: [] } }))).toMatchObject({ ok: false, errors: [expect.stringContaining('nothing to migrate')] })
  })

  test('a result that doesn\'t load is refused: specialists with no allowFrom have no operator', () => {
    const plan = planMigrate(state({ 'specialists.json': SPECIALISTS }))
    expect(plan.ok).toBe(false)
    if (!plan.ok) expect(plan.errors[0]).toContain('no operator')
    expect(existsSync(join(dir, 'hydra.toml'))).toBe(false)
    expect(existsSync(join(dir, 'specialists.json'))).toBe(true)
  })

  test('a Slack channel becomes a place; pending says which old state is still here', () => {
    const input = state({ 'access.json': { allowFrom: ['U0OP'] }, 'specialists.json': { ops: { channel: 'C0OPS', kickoff: 'k' } } })
    const plan = planMigrate({ ...input, platform: 'slack' })
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.text).toContain('home_place = "slack:C0OPS"')
    expect(plan.text).toContain('addresses = ["slack:U0OP"]')
    expect(accessStep.pending(dir)).toBe(true)
    expect(specialistsStep.pending(dir)).toBe(true)
    applyMigrate(dir, plan)
    expect(accessStep.pending(dir)).toBe(false)
    expect(specialistsStep.pending(dir)).toBe(false)
  })
})

describe('hydra migrate: found in review', () => {
  const okPlan = (input: MigrateInput) => { const p = planMigrate(input); if (!p.ok) throw new Error(p.errors.join('\n')); return p }
  const endState = () => Object.fromEntries(readdirSync(dir).sort().map(f => [f, read(f)]))

  test('never writes a hydra.toml without an operator', () => {
    expect(planMigrate(state({ 'access.json': { allowFrom: ['U012ABCDEF'] } }))).toMatchObject({ ok: false, errors: [expect.stringContaining('no allowFrom id is a discord user id')] })
    expect(existsSync(join(dir, 'hydra.toml'))).toBe(false)
    expect(planMigrate(state({ 'access.json': { allowFrom: [] }, 'specialists.json': { ops: { kickoff: 'k' } } }))).toMatchObject({ ok: false, errors: [expect.stringContaining('no operator')] })
  })

  test('allowFrom ids are trimmed and deduplicated, numbers taken as ids; no false note', () => {
    const plan = okPlan(state({ 'access.json': { allowFrom: [' 100000000000000001', '100000000000000001', 100000000000000002] } }))
    expect(plan.text).toContain('[people.operator]\naddresses = ["discord:100000000000000001"]')
    expect(plan.notes.filter(n => n.includes('isn\'t the operator'))).toHaveLength(1)
  })

  test('a crash before the commit point leaves the old state working; running again completes it', () => {
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    applyMigrate(dir, okPlan(input), { stopAfter: 'stage' })
    expect(existsSync(join(dir, 'hydra.toml'))).toBe(false)
    expect(JSON.parse(read('access.json'))).toEqual(ACCESS)
    applyMigrate(dir, okPlan(input))
    const once = endState()
    expect(Object.keys(once)).toEqual(['access.json.migrated', 'hydra.toml', 'specialist-threads.json', 'specialists.json.migrated'])
  })

  test('a crash after the commit point is finished, not planned again, and ends the same', () => {
    const clean = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    applyMigrate(dir, okPlan(clean))
    const want = endState()
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    applyMigrate(dir, okPlan(input), { stopAfter: 'journal' })
    expect(planMigrate(input)).toMatchObject({ ok: false, errors: [expect.stringContaining('interrupted after it committed')] })
    expect(finishMigrate(dir)).toBe(true)
    expect(endState()).toEqual(want)
    expect(finishMigrate(dir)).toBe(false)
  })

  test('the operator note names the id chosen, not allowFrom\'s first', () => {
    const plan = planMigrate(state({ 'access.json': { allowFrom: ['U0XYZ', '222'] } }))
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.notes[0]).toStartWith('discord:222 is the operator')
  })

  test('a backup already there with other content is kept: the new one takes the next name', () => {
    const plan = okPlan(state({ 'access.json': ACCESS, 'access.json.migrated': '{"older":true}' }))
    expect(plan.writes['access.json.migrated']).toBeUndefined()
    expect(JSON.parse(plan.writes['access.json.2.migrated'])).toEqual(ACCESS)
  })

  test('state files are written 0600, as the daemon writes them', () => {
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    applyMigrate(dir, okPlan(input))
    for (const f of readdirSync(dir)) expect((statSync(join(dir, f)).mode & 0o777).toString(8)).toBe('600')
  })

  test('existing pointers are merged (newer wins) and backed up; a different backup is never overwritten', () => {
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS, 'specialist-threads.json': { ops: { threadId: '1234', updatedAt: 99 }, desk: { threadId: '777', updatedAt: 1 } } })
    const plan = okPlan(input)
    expect(JSON.parse(plan.writes['specialist-threads.json'])).toEqual({ ops: { threadId: '1234', updatedAt: 99 }, desk: { threadId: '777', updatedAt: 1 } })
    expect(plan.writes['specialist-threads.json.migrated']).toBeDefined()
    writeFileSync(join(dir, 'specialist-threads.json.migrated'), '{"older":true}')
    expect(planMigrate(input)).toMatchObject({ ok: false, errors: [expect.stringContaining('specialist-threads.json.migrated already exists with other content')] })
  })

  test('a relative kickoffFile is made absolute from the old daemon\'s folder; an unnameable channel is left out, both with a note', () => {
    const input = state({ 'access.json': { allowFrom: ['U0OP'] }, 'specialists.json': { ops: { kickoffFile: 'prompts/k.md', channel: 'D0123ABC' } } })
    const plan = okPlan({ ...input, platform: 'slack', daemonCwd: '/opt/hydra' })
    expect(plan.text).toContain('kickoff_file = "/opt/hydra/prompts/k.md"')
    expect(plan.text).not.toContain('home_place =')
    expect(plan.notes.join('\n')).toContain('was relative to the daemon\'s folder')
    expect(plan.notes.join('\n')).toContain('channel D0123ABC isn\'t a channel hydra.toml can name')
  })

  test('kickoffs with DEL or a lone surrogate still write TOML that loads', () => {
    const plan = okPlan(state({ 'access.json': ACCESS, 'specialists.json': { ops: { kickoff: 'a\u007fb\ud800c' } } }))
    const loaded = loadHydraConfig(plan.text, env)
    expect(loaded.ok && loaded.config.specialists.ops.kickoff).toBe('a\u007fb\ufffdc')
  })
})

describe('merging steps', () => {
  test('people merge by address, unioning roles; the first id wins and a later step\'s references follow it', () => {
    const { doc, conflicts, notes } = mergeDocs([
      { operator: 'operator', people: { operator: { addresses: ['slack:U0OP'] } } },
      { people: { op: { addresses: ['slack:U0OP'], roles: ['staff'], name: 'Op' }, ana: { addresses: ['slack:U0ANA'], roles: ['staff'] } }, rules: [{ place: 'slack:#help', person: 'op', target: 'ops' }] },
    ])
    expect(conflicts).toEqual([])
    expect(doc.people).toEqual({ operator: { addresses: ['slack:U0OP'], roles: ['staff'], name: 'Op' }, ana: { addresses: ['slack:U0ANA'], roles: ['staff'] } })
    expect(doc.rules).toEqual([{ place: 'slack:#help', person: 'operator', target: 'ops' }])
    expect(notes).toEqual([])
  })

  test('a rule still written with `from` has its person followed too', () => {
    const { doc } = mergeDocs([
      { operator: 'operator', people: { operator: { addresses: ['slack:U0OP'] } } },
      { people: { lee: { addresses: ['slack:U0OP'] } }, rules: [{ at: 'slack:#help', from: 'lee', to: 'ops' }] },
    ])
    expect(doc.rules).toEqual([{ at: 'slack:#help', from: 'operator', to: 'ops' }])
  })

  test('specialists merge key by key; the same key with different values conflicts', () => {
    expect(mergeDocs([{ specialists: { ops: { workdir: '/w', kickoff: 'p' } } }, { specialists: { ops: { pinned_to: ['app:a'], reachable_by: ['staff'] } } }]).doc.specialists)
      .toEqual({ ops: { workdir: '/w', kickoff: 'p', pinned_to: ['app:a'], reachable_by: ['staff'] } })
    expect(mergeDocs([{ specialists: { ops: { workdir: '/w' } } }, { specialists: { ops: { workdir: '/x' } } }]).conflicts).toEqual(['specialists.ops.workdir: "/w" vs "/x"'])
  })

  test('people whose names read alike are listed for the operator to merge', () => {
    expect(mergeDocs([{ people: { op: { addresses: ['slack:U01'], name: 'Op C' }, 'op-c': { addresses: ['discord:1'], name: 'op-c' } } }]).notes)
      .toEqual(['people.op and people.op-c may be the same human: to merge, move every address into one and drop the other'])
  })
})

describe('toToml', () => {
  test('writes what Bun.TOML reads back: nested tables, quoted keys, [[rules]], top-level values', () => {
    const doc = {
      operator: 'op',
      slack: { apps: { default: { bot_token_env: 'T' } } },
      people: { op: { addresses: ['slack:U0OP'], roles: ['staff'] } },
      specialists: { ops: { workdir: '/w', prompt: 'line one\n"quoted"', max: 5 } },
      places: { 'slack:#help': { messages: 'all', files: true } },
      rules: [{ place: 'slack:#help', person: 'staff', target: 'ops' }],
      guard: { command: '/bin/g', timeout: '2s' },
    }
    expect(Bun.TOML.parse(toToml(doc))).toEqual(doc)
  })
})

describe('bootRefusal: hydra.toml beside the old state it replaces', () => {
  const TOML = 'operator = "op"\n[people.op]\naddresses = ["discord:1"]\n'
  test('refuses, naming each old state, only while hydra.toml has content', () => {
    expect(bootRefusal(state({ 'specialists.json': SPECIALISTS }).stateDir)).toBeUndefined()
    // access.json's channels and settings need a hydra.toml to live in: without one the daemon will not start on them.
    expect(bootRefusal(state({ 'access.json': ACCESS }).stateDir)).toContain("Run 'hydra migrate'")
    expect(bootRefusal(state({ 'hydra.toml': '\n', 'specialists.json': SPECIALISTS }).stateDir)).toBeUndefined()
    // The daemon's test for "in use": a comment-only file isn't; one that doesn't parse is.
    expect(bootRefusal(state({ 'hydra.toml': '# nothing yet\n', 'specialists.json': SPECIALISTS }).stateDir)).toBeUndefined()
    expect(bootRefusal(state({ 'hydra.toml': 'operator = \n', 'specialists.json': SPECIALISTS }).stateDir)).toContain('specialists.json')
    expect(bootRefusal(state({ 'hydra.toml': TOML, 'access.json': { allowFrom: [] } }).stateDir)).toBeUndefined()
    const r = bootRefusal(state({ 'hydra.toml': TOML, 'specialists.json': SPECIALISTS, 'access.json': ACCESS, 'slack-watch.json': '{}' }).stateDir)
    expect(r).toContain('old state it replaces is still in')
    expect(r).toContain('access.json, specialists.json, slack-watch.json')
    expect(r).toContain("Run 'hydra migrate'")
  })
  test('refuses while a migration is half committed, until hydra migrate finishes it', () => {
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    const plan = planMigrate(input)
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    applyMigrate(dir, plan, { stopAfter: 'journal' })
    expect(bootRefusal(dir)).toContain("was interrupted after it committed; run 'hydra migrate' to finish it")
    finishMigrate(dir)
    expect(bootRefusal(dir)).toBeUndefined()
  })

  test('after hydra migrate, nothing is pending', () => {
    const input = state({ 'access.json': ACCESS, 'specialists.json': SPECIALISTS })
    const plan = planMigrate(input)
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    applyMigrate(dir, plan)
    expect(bootRefusal(dir)).toBeUndefined()
  })
})

describe('incremental migrate: what\'s pending is appended to an existing hydra.toml', () => {
  const HAND = '# my config\noperator = "op"\n\n[people.op]\nname = "Op"\naddresses = ["discord:100000000000000001"]\n\n[specialists.chief]\nworkdir = "/w"\n'
  test('pending specialists are appended; the operator\'s file stays byte for byte, and allowFrom\'s person merges into theirs', () => {
    const input = state({ 'hydra.toml': HAND, 'access.json': ACCESS, 'specialists.json': { ops: { channel: '555', kickoff: 'be ops', threadId: '900' } } })
    const plan = planMigrate(input)
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.text.startsWith(HAND.trimEnd())).toBe(true)
    expect(plan.notes[0]).toBe('appends to the existing hydra.toml, leaving what\'s there as it is: [people.person-2], [specialists.ops], [places."discord:300"]')
    // allowFrom's operator is hydra.toml's op already: the note names op, not the step's own id.
    expect(plan.notes[1]).toStartWith('discord:100000000000000001 is the operator, as people.op')
    const loaded = loadHydraConfig(plan.text, env)
    if (!loaded.ok) throw new Error('must load')
    expect(loaded.config.operator).toBe('op')
    expect(Object.keys(loaded.config.specialists)).toEqual(['chief', 'ops'])
    applyMigrate(dir, plan)
    expect(read('hydra.toml')).toBe(plan.text)
    expect(existsSync(join(dir, 'specialists.json'))).toBe(false)
    expect(bootRefusal(dir)).toBeUndefined()
  })

  test('a change to what hydra.toml already says is refused, naming it', () => {
    const input = state({ 'hydra.toml': HAND, 'specialists.json': { chief: { channel: '555', kickoff: 'k' } } })
    expect(planMigrate(input)).toMatchObject({ ok: false, errors: [expect.stringContaining('two sources disagree on specialists.chief.workdir')] })
    expect(appendOnly({ people: { a: { addresses: ['x'] } } }, { people: { a: { addresses: ['x'], roles: ['staff'] } } })).toEqual({ refusal: expect.stringContaining('[people.a]') })
    expect(appendOnly({ people: { a: { name: 'A', addresses: ['x'] } } }, { people: { a: { addresses: ['x'], name: 'A' } } })).toEqual({ doc: {}, tables: [] })
  })

  test('a hydra.toml with only comments is kept above the migrated content', () => {
    const plan = planMigrate(state({ 'hydra.toml': '# notes to self\n', 'access.json': ACCESS }))
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.text.startsWith('# notes to self\n\n# Written by `hydra migrate`')).toBe(true)
    expect(loadHydraConfig(plan.text, env).ok).toBe(true)
  })

  test('the existing text is an exact prefix: CRLF and trailing blank lines kept, new lines in the file\'s style', () => {
    const CRLF = '# c\r\noperator = "op"\r\n\r\n[people.op]\r\naddresses = ["discord:100000000000000001"]  \r\n\r\n\r\n'
    const plan = planMigrate(state({ 'hydra.toml': CRLF, 'specialists.json': { ops: { kickoff: 'k' } }, 'access.json': { allowFrom: ['100000000000000001'] } }))
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.text.startsWith(CRLF)).toBe(true)
    expect(/[^\r]\n/.test(plan.text)).toBe(false)
    expect(loadHydraConfig(plan.text, env).ok).toBe(true)
  })

  test('nothing to add: hydra.toml is left exactly as it is, with no header, and the old state is still retired', () => {
    const MINE = 'operator = "op"\n[people.op]\naddresses = ["discord:100000000000000001"]\n'
    const plan = planMigrate(state({ 'hydra.toml': MINE, 'access.json': { allowFrom: ['100000000000000001'], dmPolicy: 'pairing' } }))
    if (!plan.ok) throw new Error(plan.errors.join('\n'))
    expect(plan.text).toBe(MINE)
    expect(plan.notes[0]).toBe('nothing to add to hydra.toml; it is left as it is')
    expect(plan.consumed).toContain('access.json')
    expect(plan.writes['access.json']).toBeUndefined()
  })

  test('a table set inline at the top is refused by name, not by a parse error', () => {
    const INLINE = 'operator = "op"\npeople = { op = { addresses = ["discord:100000000000000001"] } }\n'
    expect(planMigrate(state({ 'hydra.toml': INLINE, 'access.json': { allowFrom: ['100000000000000001', '100000000000000002'] } })))
      .toMatchObject({ ok: false, errors: [expect.stringContaining('hydra.toml sets people inline or with dotted keys at the top of the file')] })
  })

  test('a change to an existing table lists the exact edits to make by hand', () => {
    const MINE = 'operator = "op"\n[people.op]\naddresses = ["discord:100000000000000001"]\n[specialists.ops]\nworkdir = "/w"\n'
    const input = state({ 'hydra.toml': MINE, 'specialists.json': { ops: { kickoff: 'be ops', channel: '555' } } })
    const plan = planMigrate({ ...input, spawnCwd: '/w' })
    expect(plan.ok).toBe(false)
    if (!plan.ok) {
      expect(plan.errors[0]).toContain('Make these edits by hand, then run hydra migrate again:')
      expect(plan.errors[0]).toContain('- under [specialists.ops]: add kickoff = "be ops"')
      expect(plan.errors[0]).toContain('- under [specialists.ops]: add home_place = "555"')
    }
  })

  test('nothing pending beside an existing hydra.toml: migrated', () => {
    expect(planMigrate(state({ 'hydra.toml': HAND }))).toMatchObject({ ok: false, errors: [expect.stringContaining('nothing is left to migrate')] })
  })
})
