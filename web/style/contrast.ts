// How far apart in lightness two colours are, 1 to 21, as WCAG measures it. The page and the theme check share it.

/** One channel, 0 to 1, as light. */
export const lin = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4

/** Both colours as light: red, green, blue, each 0 to 1. */
export function ratio(a: readonly number[], b: readonly number[]): number {
  const [x, y] = [a, b].map(c => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]! + 0.05) as [number, number]
  return Math.max(x, y) / Math.min(x, y)
}
