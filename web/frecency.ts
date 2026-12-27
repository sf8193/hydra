// The order of the sessions in ⌘K. Pure.

import { scoreAt, type Opened } from '../shared/web-reader.js'

/** The groups, in the order listed. */
const BACK = 0, NEEDS = 1, REST = 2, OPEN = 3

type Ranked = { thread?: string; name: string; need: boolean }

/**
 * With nothing typed: the chat open before this one, so that ⌘K, Enter goes back to it; then what needs the operator, as given (Home's order);
 * then the rest, the most used first; the open chat last. With something typed: the closer the name, then the more used.
 */
export function ranked<T extends Ranked>(items: readonly T[], typed: string, opened: Opened, current: string | undefined, now: number): T[] {
  const of = (i: T) => i.thread === undefined ? undefined : opened[i.thread]
  const used = (a: T, b: T) => scoreAt(of(b), now) - scoreAt(of(a), now)
  if (typed) {
    const near = (i: T) => { const at = i.name.toLowerCase().indexOf(typed); return at === 0 ? 0 : at > 0 ? 1 : 2 }
    return [...items].sort((a, b) => near(a) - near(b) || used(a, b))
  }
  const back = items.reduce<T | undefined>((best, i) => i.thread !== current && of(i) && of(i)!.at > ((best && of(best)!.at) ?? -Infinity) ? i : best, undefined)
  const group = (i: T) => i === back ? BACK : current !== undefined && i.thread === current ? OPEN : i.need ? NEEDS : REST
  return [...items].sort((a, b) => group(a) - group(b) || (group(a) === REST ? used(a, b) : 0))
}
