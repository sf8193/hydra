/** Cutting text to a length a surface can show. */

/** The first `n` characters of `t`, counted by code point, so a cut never splits an emoji or other surrogate pair. */
export const firstChars = (t: string, n: number): string => Array.from(t).slice(0, n).join('')

/**
 * `t` in at most `n` characters: whole when it fits, else cut at the last space in the cut's back half (or mid-word when there is
 * none, one long word), trailing punctuation dropped, and `…` added.
 */
export function cutAtWord(t: string, n: number): string {
  if (Array.from(t).length <= n) return t
  const head = firstChars(t, n - 1)
  const space = head.lastIndexOf(' ')
  return `${(space >= head.length / 2 ? head.slice(0, space) : head).replace(/[\s,;:.\-–—]+$/u, '')}…`
}

/** A zero-width space after every `@`, so text nobody wrote for a chat pings nobody there. */
export const defuseAt = (s: string): string => s.replace(/@/g, '@\u200b')

/** The case a key is a step of: the key before any `·<n>` a session adds to give each step of one case its own key (INC-6001·2 is a step of INC-6001). */
export const caseOf = (key: string): string => key.split('·')[0]!.trim()
