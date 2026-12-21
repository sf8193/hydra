// `line`: the order of an item's fields. It orders what the board draws and never adds or hides a field.
import { describe, expect, test } from 'bun:test'
import { DEFAULT_LINE, ITEM_FIELDS, fieldLine, lineOf, lineProblem } from '../home-layout.js'

describe('lineProblem', () => {
  test('the default order is a line', () => expect(lineProblem([...DEFAULT_LINE])).toBeUndefined())
  test('a reorder of every field is a line', () => expect(lineProblem([...ITEM_FIELDS].reverse())).toBeUndefined())
  test('the optional fields may be left out; the ones the board never hides may not', () => {
    expect(lineProblem(['key', 'holder', 'move', 'since', 'builder'])).toBeUndefined()
    expect(lineProblem(['key', 'holder', 'move', 'since'])).toContain('"builder"')
    expect(lineProblem(['key', 'holder', 'since', 'builder'])).toContain('"move"')
  })
  test('what names the item is its key or its name: either alone is a line, neither is not', () => {
    expect(lineProblem(['name', 'holder', 'move', 'since', 'builder'])).toBeUndefined()
    expect(lineProblem(['key', 'holder', 'move', 'since', 'builder'])).toBeUndefined()
    expect(lineProblem(['label', 'holder', 'move', 'since', 'builder'])).toContain('"key" or "name"')
  })
  test('refuses a word that is no field, a field listed twice, and a non-list, each by what is wrong', () => {
    expect(lineProblem([...DEFAULT_LINE, 'color'])).toContain('"color" is not a field')
    expect(lineProblem([...DEFAULT_LINE, 'key'])).toContain('"key" is listed twice')
    expect(lineProblem('key, move')).toContain('must be a list')
    expect(lineProblem([1, 2])).toContain('must be a list')
  })
})

describe('lineOf', () => {
  test('a module\'s own line wins over the surface\'s, which wins over the default', () => {
    const layout = { line: ['move', ...DEFAULT_LINE.filter(f => f !== 'move')], lines: { on_you: ['holder', ...DEFAULT_LINE.filter(f => f !== 'holder')] } } as never
    expect(lineOf(layout, 'on_you')[0]).toBe('holder')
    expect(lineOf(layout, 'on_me')[0]).toBe('move')
    expect(lineOf(undefined, 'tree')).toEqual(DEFAULT_LINE)
  })
})

describe('fieldLine', () => {
  const parts = { key: 'K-1', name: 'Name', label: '`phase`', move: 'Do it', since: '⚠ 2d', builder: 'frog' }
  test('the default order draws the key and name as one, the rest after " · "', () => expect(fieldLine(DEFAULT_LINE, parts)).toBe('K-1 Name · `phase` · Do it · ⚠ 2d · frog'))
  test('a line with the name and no key names an item that has no name by its key', () => {
    expect(fieldLine(['name', 'move'], { key: 'K-1', move: 'Do it' })).toBe('K-1 · Do it')
    expect(fieldLine(['name', 'move'], { key: 'K-1', name: 'Name', move: 'Do it' })).toBe('Name · Do it')
  })
  test('a field with no text is skipped, never an empty slot', () => expect(fieldLine(DEFAULT_LINE, { move: 'Do it' })).toBe('Do it'))
  test('another order moves fields and adds no text', () => {
    const t = fieldLine(['move', 'since', 'key', 'name', 'label', 'holder', 'builder', 'links'], parts)
    expect(t).toBe('Do it · ⚠ 2d · K-1 Name · `phase` · frog')
    expect(t.split(' · ').sort().join()).toBe(fieldLine(DEFAULT_LINE, parts).split(' · ').sort().join())
  })
})
