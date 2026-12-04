// A line diff for a person to read before they approve a change (app/config-proposals.ts): `-` lines go, `+` lines come, a few
// unchanged lines around each change, and an `@@ line N @@` header before each run of changes (N: its first line in the new text).

/** The changed middle (after the common first and last lines) the diff compares, at most, on each side: the comparison is quadratic. */
export const DIFF_MAX_LINES = 1500

type Op = { t: ' ' | '-' | '+'; line: string; newLine: number }

/**
 * The diff from `before` to `after`, `context` unchanged lines kept around each change; [] when they are the same. Undefined
 * when the changed middle is over DIFF_MAX_LINES lines on either side.
 */
export function lineDiff(before: string, after: string, context = 2): string[] | undefined {
  const a = before.split('\n'), b = after.split('\n')
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const a1 = a.slice(p, a.length - s), b1 = b.slice(p, b.length - s)
  if (!a1.length && !b1.length) return []
  if (a1.length > DIFF_MAX_LINES || b1.length > DIFF_MAX_LINES) return undefined

  // Longest common subsequence of the middle, from the end: lcs[i][j] for a1[i..], b1[j..].
  const w = b1.length + 1
  const lcs = new Uint16Array((a1.length + 1) * w)
  for (let i = a1.length - 1; i >= 0; i--) {
    for (let j = b1.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a1[i] === b1[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }
  const ops: Op[] = a.slice(0, p).map((line, k) => ({ t: ' ', line, newLine: k + 1 }))
  let i = 0, j = 0
  while (i < a1.length || j < b1.length) {
    if (i < a1.length && j < b1.length && a1[i] === b1[j]) { ops.push({ t: ' ', line: a1[i], newLine: p + j + 1 }); i++; j++ }
    // On a tie the old line goes first, so a replaced line reads as `-` then `+`.
    else if (i < a1.length && (j === b1.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) { ops.push({ t: '-', line: a1[i], newLine: p + j + 1 }); i++ }
    else { ops.push({ t: '+', line: b1[j], newLine: p + j + 1 }); j++ }
  }
  for (let k = 0; k < s; k++) ops.push({ t: ' ', line: a[a.length - s + k], newLine: b.length - s + k + 1 })

  const near = ops.map((_, k) => ops.slice(Math.max(0, k - context), k + context + 1).some(o => o.t !== ' '))
  const out: string[] = []
  ops.forEach((o, k) => {
    if (!near[k]) return
    if (k === 0 || !near[k - 1]) out.push(`@@ line ${o.newLine} @@`)
    out.push(`${o.t}${o.line}`)
  })
  return out
}
