import { describe, expect, test } from 'bun:test'
import { DEFAULT_TICKET_KEY, ticketKeyProblem, ticketRuns, ticketUrl, ticketUrlProblem, type TicketLinks } from '../tickets.js'

const t: TicketLinks = { url: 'https://linear.app/acme/issue/{key}', key: DEFAULT_TICKET_KEY }

describe('ticket links', () => {
  test('a key in a line is a run of its own, carrying its page; the rest of the line is text', () => {
    expect(ticketRuns('NOCF-123 Jwt upgrade ipseity, then NOCF-9', t)).toEqual([
      { text: 'NOCF-123', url: 'https://linear.app/acme/issue/NOCF-123' }, { text: ' Jwt upgrade ipseity, then ' }, { text: 'NOCF-9', url: 'https://linear.app/acme/issue/NOCF-9' }])
  })
  test('with no links set, or no key in the text, the text is one run', () => {
    expect(ticketRuns('NOCF-123 x', undefined)).toEqual([{ text: 'NOCF-123 x' }])
    expect(ticketRuns('no key here, PR #12, utf-8, A-1', t)).toEqual([{ text: 'no key here, PR #12, utf-8, A-1' }])
    expect(ticketRuns('', t)).toEqual([{ text: '' }])
  })
  test('a key inside a longer word or number is not one', () => {
    expect(ticketRuns('xNOCF-123 NOCF-123x SHA-256bit', t).every(r => !r.url)).toBe(true)
  })
  test('ticketUrl links a whole key only, escaped into the template', () => {
    expect(ticketUrl('NOCF-123', t)).toBe('https://linear.app/acme/issue/NOCF-123')
    expect(ticketUrl('NOCF-123 x', t)).toBeUndefined()
    expect(ticketUrl('CASE-1\nrefund', t)).toBeUndefined()
    expect(ticketUrl('NOCF-123', undefined)).toBeUndefined()
    expect(ticketUrl('A/B', { url: 'https://x.test/{key}', key: '[A-Z]/[A-Z]' })).toBe('https://x.test/A%2FB')
  })
})

describe('what the loader accepts is what the matchers can use', () => {
  test('a url with a space, "<" or ">" after the key is refused', () => {
    expect(ticketUrlProblem('https://x.test/ a b/{key}')).toBeDefined()
    expect(ticketUrlProblem('https://x.test/{key}/a>b')).toBeDefined()
    expect(ticketUrlProblem('https://x.test/issue/{key}')).toBeUndefined()
  })
  test('a key pattern that is only balanced once wrapped is refused', () => {
    expect(ticketKeyProblem('a)|(b')).toBeDefined()
  })
  test('a key may begin or end with a non-word character', () => {
    expect(ticketRuns('see #123 now', { url: 'https://x.test/{key}', key: '#\\d+' }).map(r => r.url)).toEqual([undefined, 'https://x.test/%23123', undefined])
  })
})
