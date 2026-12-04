import { expect, test } from 'bun:test'
import { DIFF_MAX_LINES, lineDiff } from '../../shared/line-diff.js'

test('a diff shows what goes and what comes, two unchanged lines around each change, and a header with its line in the new file', () => {
  const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n')
  const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].join('\n')
  expect(lineDiff(before, after)).toEqual(['@@ line 1 @@', ' a', '-b', '+B', ' c', ' d', '@@ line 9 @@', ' i', ' j', '+k'])
  expect(lineDiff(before, before)).toEqual([])
  // A line moved is a line gone and a line come: nothing it does is hidden.
  expect(lineDiff('x\ny\nz', 'y\nz\nx')).toEqual(['@@ line 1 @@', '-x', ' y', ' z', '+x'])
})

test(`a changed middle over ${DIFF_MAX_LINES} lines is not compared`, () => {
  const many = (tag: string) => Array.from({ length: DIFF_MAX_LINES + 1 }, (_, i) => `${tag}${i}`).join('\n')
  expect(lineDiff(many('a'), many('b'))).toBeUndefined()
  expect(lineDiff('keep\n' + many('a'), 'keep\n' + many('a') + '\nnew')).toEqual(['@@ line ' + (DIFF_MAX_LINES + 1) + ' @@', ` a${DIFF_MAX_LINES - 1}`, ` a${DIFF_MAX_LINES}`, '+new'])
})
