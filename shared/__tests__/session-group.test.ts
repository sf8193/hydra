// The web app's group of a chat: nothing without groups, and one fixed order of who decides.
import { describe, expect, test } from 'bun:test'
import { effectiveGroups, resolveRootGroup, type RootGroupInput } from '../session-group.js'
import type { GroupDef } from '../../config/types.js'

const app = (id: string) => ({ id, displayName: id.toUpperCase() })
const TWO = { sales: app('sales'), ops: app('ops') }
const GROUPS: GroupDef[] = [
  { id: 'trading', label: 'Trading', specialists: ['desk'], paths: ['/a/hydra'] },
  { id: 'web', label: 'Web', slackApps: ['ops'], paths: ['/a/hydra/web', '/a/hydra'] },
]
const of = (input: RootGroupInput) => resolveRootGroup(input, GROUPS, TWO)

describe('effectiveGroups', () => {
  test('no declared group and at most one Slack app: no grouping, whatever is stored', () => {
    expect(effectiveGroups(undefined, { sales: app('sales') })).toEqual([])
    expect(resolveRootGroup({ manualGroup: 'x', inferredGroup: 'x', slackApps: ['sales'] }, undefined, { sales: app('sales') })).toBeUndefined()
  })

  test('two Slack apps group by themselves; a declared group takes its app over', () => {
    expect(effectiveGroups([], TWO)).toEqual([{ id: 'slack:sales', label: 'SALES' }, { id: 'slack:ops', label: 'OPS' }])
    expect(effectiveGroups(GROUPS, TWO).map(g => g.id)).toEqual(['trading', 'web', 'slack:sales'])
  })
})

describe('resolveRootGroup', () => {
  test('the move, then specialist, Slack app, folder, guess', () => {
    const all: RootGroupInput = { manualGroup: 'slack:sales', specialist: 'desk', slackApps: ['ops'], paths: ['/a/hydra'], inferredGroup: 'web' }
    expect(of(all)).toBe('slack:sales')
    expect(of({ ...all, manualGroup: undefined })).toBe('trading')
    expect(of({ slackApps: ['ops'], paths: ['/a/hydra'] })).toBe('web')
    expect(of({ slackApps: ['sales'], paths: ['/a/hydra'] })).toBe('slack:sales')
    expect(of({ paths: ['/a/hydra'], inferredGroup: 'web' })).toBe('trading')
    expect(of({ paths: ['/elsewhere'], inferredGroup: 'web' })).toBe('web')
  })

  test('a move to none beats every rule; a group since removed is passed over', () => {
    expect(of({ manualGroup: '', specialist: 'desk', inferredGroup: 'web' })).toBeUndefined()
    expect(of({ manualGroup: 'gone', specialist: 'desk' })).toBe('trading')
    expect(of({ inferredGroup: 'gone' })).toBeUndefined()
  })

  test('a declared group beats a synthetic one even when its app is bound second', () => {
    expect(of({ slackApps: ['sales', 'ops'] })).toBe('web')
  })

  test('file order, not binding order, picks between declared groups', () => {
    const groups = [{ id: 'first', label: 'F', slackApps: ['ops'] }, { id: 'second', label: 'S', slackApps: ['sales'] }]
    expect(resolveRootGroup({ slackApps: ['sales', 'ops'] }, groups, TWO)).toBe('first')
  })

  test('a lone Slack app gets no group of its own, even beside declared ones', () => {
    expect(resolveRootGroup({ slackApps: ['sales'] }, [{ id: 'trading', label: 'T' }], { sales: app('sales') })).toBeUndefined()
  })

  test('the longest path wins on a folder boundary; equal lengths go to the first group', () => {
    expect(of({ paths: ['/a/hydra/web/src'] })).toBe('web')
    expect(of({ paths: [undefined, '/a/hydra/', '/a/hydra/web'] })).toBe('web')
    expect(of({ paths: ['/a/hydra/x'] })).toBe('trading')
    expect(of({ paths: ['/a/hydra-web'] })).toBeUndefined()
    expect(resolveRootGroup({ paths: ['/x'] }, [{ id: 'all', label: 'All', paths: ['/'] }], {})).toBe('all')
  })
})
