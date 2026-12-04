import { describe, test, expect } from 'bun:test'
import { formatStateLine, formatRoundBadge, BADGE_MAX } from '../../sessions/anchor-state.js'

describe('formatStateLine', () => {
  test('▼ with defending (owner turn = bottom of inning)', () => {
    expect(formatStateLine('⚔️', 'review', formatRoundBadge('', 'bottom', 1, 3), '🟦 pixel (The Owner) is defending...'))
      .toBe('> **⚔️ REVIEW ¹▼₃** — 🟦 pixel (The Owner) is defending...')
  })

  test('▲ with attacking (critic turn = top of inning)', () => {
    expect(formatStateLine('⚔️', 'review', formatRoundBadge('', 'top', 2, 3), '🔥 ember (The Critic) is attacking...'))
      .toBe('> **⚔️ REVIEW ²▲₃** — 🔥 ember (The Critic) is attacking...')
  })

  test('the badge draws real counts, round 0, and no half while the operator decides', () => {
    expect(formatRoundBadge('', 'top', 12, 20)).toBe('¹²▲₂₀')
    expect(formatRoundBadge('⚔️', 'bottom', 0, 20)).toBe('⚔️⁰▼₂₀')
    expect(formatRoundBadge('', undefined, 0, 20)).toBe('⁰₂₀')
    expect(formatRoundBadge('', 'top', 99, 99)).toBe('⁹⁹▲₉₉')
    expect(formatRoundBadge('', 'top', 100, 250)).toBe('⁹⁹⁺▲₉₉₊')
    expect(formatRoundBadge('', 'bottom', 0)).toBe('⁰▼')
    expect(BADGE_MAX).toBe(99)
  })

  test('no position renders without gap', () => {
    expect(formatStateLine('🔨', 'build', '', 'critic is reviewing...'))
      .toBe('> **🔨 BUILD** — critic is reviewing...')
  })
})
