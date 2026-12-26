// Golden: which tools every non-restricted session may call, over every tool the daemon defines. Written against the
// code before the restricted tool set and kept green through it: adding a type must not move any other type.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { codexStaticTools } from '../../engines/bridge-tools.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { advertiseTools, getToolsForSession, isToolAllowed, pushChangedToolSurfaces } from '../../sessions/tool-surface.js'
import { UNIVERSAL_TOOLS } from '../../shared/tool-definitions.js'
import { DECISION_TOOL_NAMES, LEGIBILITY_TOOL_NAMES } from '../../shared/constants.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { discord } from '../../shared/gateways/discord.js'

process.stderr.write = (() => true) as any

const ALL = UNIVERSAL_TOOLS.map(t => t.name).sort()
const mk = (id: string, sessionType: string, extra: Record<string, unknown> = {}) => registry.set(id, {
  sessionId: id, tmuxName: id, topic: 't', threadId: `th-${id}`, createdAt: Date.now(), lastActive: Date.now(),
  listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType, ...extra,
} as any)

afterEach(() => _setHydraConfigForTesting(undefined))

const allowed = (id: string) => ALL.filter(n => isToolAllowed(id, n))

// The snapshot is the surface before decisions existed: with `[decisions] enabled` unset, nothing of them is offered or allowed.
test('tool surface of each non-restricted session, advertised and enforced, is pinned', () => {
  mk('g-owner', 'thread_owner'); mk('g-guest', 'thread_guest'); mk('g-orch', 'master_orchestrator')
  mk('g-guest-proto', 'thread_guest', { capabilities: ['protocol_context'] })
  mk('g-owner-spawn', 'thread_owner', { capabilities: ['protocol_spawn'] })
  try {
    const surface: Record<string, { allowed: string[]; advertised: string[] }> = {}
    for (const id of ['g-owner', 'g-guest', 'g-orch', 'g-guest-proto', 'g-owner-spawn', 'main', 'unregistered-id']) {
      surface[id] = { allowed: allowed(id), advertised: getToolsForSession(id).map(t => t.name).sort() }
    }
    expect(surface).toMatchSnapshot()
  } finally {
    for (const id of ['g-owner', 'g-guest', 'g-orch', 'g-guest-proto', 'g-owner-spawn']) registry.delete(id)
  }
})

// With decisions on, a thread owner gains the decision tools and nothing else; a guest and the orchestrator (main) gain none.
test('turning decisions on adds the decision tools to the sessions that have them, and only those', () => {
  mk('g-owner', 'thread_owner'); mk('g-guest', 'thread_guest'); mk('g-orch', 'master_orchestrator')
  try {
    const names = (id: string): string[][] => [allowed(id), getToolsForSession(id).map(t => t.name).sort()]
    const off = Object.fromEntries(['g-owner', 'g-guest', 'g-orch', 'main'].map(id => [id, names(id)]))
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } })
    const gained = (id: string) => names(id).map((on, i) => on.filter(n => !off[id][i].includes(n)))
    expect(gained('g-owner')).toEqual([[...DECISION_TOOL_NAMES].sort(), [...DECISION_TOOL_NAMES].sort()])
    for (const id of ['g-orch', 'g-guest', 'main']) expect(gained(id)).toEqual([[], []])
  } finally {
    for (const id of ['g-owner', 'g-guest', 'g-orch']) registry.delete(id)
  }
})

// Guards: the ticket reporter offered where nothing lists tickets, or to an engine whose word for Linear's answer nothing checks.
test('where hydra draws the chats, main and a mod-running owner gain the ticket reporter, and no other session', () => {
  mk('g-owner', 'thread_owner'); mk('g-guest', 'thread_guest'); mk('g-agy', 'thread_owner', { engine: 'agy' })
  const has = (id: string) => [isToolAllowed(id, 'report_linear_ticket'), getToolsForSession(id).some(t => t.name === 'report_linear_ticket')]
  // What a page it sends becomes, said only where that is so.
  const told = (tools = getToolsForSession('g-owner')) => tools.find(t => t.name === 'reply')!.description.includes('is shown beside the chat')
  try {
    expect([has('g-owner'), told()]).toEqual([[false, false], false])
    discord.drawsChats = true
    for (const id of ['main', 'g-owner']) expect(has(id)).toEqual([true, true])
    for (const id of ['g-guest', 'g-agy']) expect(has(id)).toEqual([false, false])
    // Codex and Antigravity take their list at launch.
    expect([told(), told(codexStaticTools(false, true)), told(codexStaticTools(false, false))]).toEqual([true, true, false])
  } finally {
    delete discord.drawsChats
    for (const id of ['g-owner', 'g-guest', 'g-agy']) registry.delete(id)
  }
})

// With [experiments] legibility_gate on, every mod-enabled session kind gains report_legibility_gate (and nothing else); non-mod engines (e.g. agy) are gated daemon-side and do not gain it.
test('turning [experiments] legibility_gate on adds report_legibility_gate only to mod-enabled engines', () => {
  mk('g-owner', 'thread_owner'); mk('g-guest', 'thread_guest'); mk('g-orch', 'master_orchestrator')
  mk('g-restricted', 'thread_owner', { policy: { specialist: 'ops', restricted: true, id: 'r' } })
  mk('g-confined', 'thread_owner', { policy: { specialist: 'ops', restricted: false, canOnlyWriteTo: { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] }, id: 'c' } })
  mk('g-agy', 'thread_owner', { engine: 'agy' })
  try {
    const modIds = ['g-owner', 'g-guest', 'g-orch', 'g-restricted', 'g-confined', 'main']
    const allIds = [...modIds, 'g-agy']
    const names = (id: string): string[][] => [allowed(id), getToolsForSession(id).map(t => t.name).sort()]
    const off = Object.fromEntries(allIds.map(id => [id, names(id)]))
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })
    const gained = (id: string) => names(id).map((on, i) => on.filter(n => !off[id][i].includes(n)))
    const expected = [[...LEGIBILITY_TOOL_NAMES].sort(), [...LEGIBILITY_TOOL_NAMES].sort()]
    for (const id of modIds) expect(gained(id)).toEqual(expected)
    expect(gained('g-agy')).toEqual([[], []])
  } finally {
    for (const id of ['g-owner', 'g-guest', 'g-orch', 'g-restricted', 'g-confined', 'g-agy']) registry.delete(id)
  }
})

// Regression: main has no registry entry, so pushChangedToolSurfaces must still push tools_update to main on config reload.
test('pushChangedToolSurfaces pushes tools_update to main when legibility_gate toggles on and off', () => {
  const pushed: Array<{ id: string; hasReporter: boolean }> = []
  const spy = spyOn(transport, 'sendOrQueue').mockImplementation(((id: string, msg: { type: string; tools?: Array<{ name: string }> }) => {
    if (msg.type === 'tools_update') pushed.push({ id, hasReporter: !!msg.tools?.some(t => t.name === 'report_legibility_gate') })
  }) as any)
  try {
    _setHydraConfigForTesting(EMPTY_CONFIG)
    advertiseTools('main')
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { legibilityGate: true } })
    pushChangedToolSurfaces()
    _setHydraConfigForTesting(EMPTY_CONFIG)
    pushChangedToolSurfaces()
    expect(pushed).toEqual([
      { id: 'main', hasReporter: true },
      { id: 'main', hasReporter: false },
    ])
  } finally {
    spy.mockRestore()
  }
})

// Guards: every session on Discord or Slack paying for a checklist nothing draws there.
test('only where hydra draws the chats does a thread\'s own session get a checklist in its progress', () => {
  mk('g-owner', 'thread_owner'); mk('g-guest', 'thread_guest')
  const list = (id: string) => JSON.stringify(getToolsForSession(id))
  try {
    const [owner, guest] = [list('g-owner'), list('g-guest')]
    expect(owner).not.toContain('plan":{"type":"array"')
    discord.drawsChats = true
    expect(list('g-owner')).toContain('plan":{"type":"array"')
    expect(list('g-guest')).not.toContain('plan":{"type":"array"')
    delete discord.drawsChats
    expect([list('g-owner'), list('g-guest')]).toEqual([owner, guest])
  } finally {
    delete discord.drawsChats
    for (const id of ['g-owner', 'g-guest']) registry.delete(id)
  }
})
