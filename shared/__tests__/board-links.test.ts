import { expect, test } from 'bun:test'
import { ciKey, linkKey } from '../board-links.js'

const PR = 'https://github.com/o/r/pull/42'

// Guards: a link that only looks like a PR's page taking a PR's CI mark, or keyed as it was typed so one page is two links.
test('only a PR\'s own page or its /files is keyed as the PR', () => {
  for (const page of [PR, `${PR}/`, `${PR}/files`, `${PR}/files/?w=1`, `${PR}?tab=1`, 'HTTP://GitHub.com/O/R/pull/42/files']) expect([page, ciKey(page)]).toEqual([page, PR])
  expect(ciKey(`${PR}/foo/pull/99`)).toBe(`${PR}/foo/pull/99`)
  for (const inside of [`${PR}#issuecomment-1`, `${PR}/commits/abc`, `${PR}/filesystem`, `https://evil.com/?u=${PR}`]) expect(ciKey(inside)).toBe(inside)
  expect(ciKey('https://Example.COM/a/b/pull/42?tab=1')).toBe('https://example.com/a/b/pull/42?tab=1')
})

// Guards: two pages of GitHub that differ in case taken for one link because their address starts as a PR's does.
test('linkKey folds the case of a PR\'s repo, and of nothing else', () => {
  expect(linkKey('http://github.com/Owner/Repo/pull/42/commits/ABC')).toBe('https://github.com/owner/repo/pull/42/commits/ABC')
  for (const url of ['http://example.com/A', 'https://github.com/Owner/Repo/pull/notanumber', 'https://github.com/Owner/Repo/pull/42x', 'https://github.com/Owner/Re%20po/pull/42']) expect(linkKey(url)).toBe(url)
})
