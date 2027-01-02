import type { Address, Person } from './types.js'

/**
 * Whether another app (a Slack or Discord bot) is heard at all: hydra.toml declares it, a `[people]` entry of its own holds its address. Declared, it
 * is a person: `allow`, `reachable_by` and the mention rule judge it as they judge anyone. Undeclared, it is not heard.
 * Never the operator's entry: a message an app posted under the operator's address (with their user token) is not heard, so it can't pass for their own words.
 * Hydra's own apps are never heard, declared or not: the caller drops those first.
 */
export function hearsApp(people: Readonly<Record<string, Person>>, operator: string | undefined, from: Address | undefined): boolean {
  return !!from && Object.values(people).some(p => p.id !== operator && p.addresses.includes(from))
}
