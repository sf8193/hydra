import { spelledPerson, spelledRole } from '../shared/value-kind.js'
import { BUILTIN_ROLES, type Address, type Person, type Platform } from './types.js'
import { has, ID_RE, type Table, type Readers } from './readers.js'
import { LOCAL_NAME_RE } from '../shared/gateways/local.js'

// Reads [people]: who the daemon knows, their addresses and roles.
const BUILTIN: readonly string[] = BUILTIN_ROLES
const ADDRESS_RE: Record<Platform, RegExp> = {
  discord: /^discord:\d+$/,
  slack: /^slack:[UW][A-Z0-9]+$/,
  local: new RegExp(`^local:${LOCAL_NAME_RE.source.slice(1)}`),
  github: /^github:[a-z0-9](?:[a-z0-9-]{0,38})$/,
}

/** `slack:U0TEST`, `discord:123`, `github:Alice` → canonical form (GitHub logins lowercased), or undefined. */
export function normalizeAddress(raw: string): Address | undefined {
  const platform = raw.split(':')[0] as Platform
  if (!Object.hasOwn(ADDRESS_RE, platform)) return undefined
  const a = platform === 'github' ? raw.toLowerCase() : raw
  return ADDRESS_RE[platform].test(a) ? a as Address : undefined
}

export function readPeople(doc: Table, r: Readers) {
  const { error, unknownKeys, table, str, strList } = r
  // --- people --------------------------------------------------------------------------------------------------------

  const people: Record<string, Person> = {}
  const owner = new Map<Address, string>()
  for (const [id, raw] of Object.entries(table(doc.people, 'people') ?? {})) {
    const path = `people.${id}`
    if (!ID_RE.test(id)) error(path, 'a person\'s id must be lowercase letters, digits and dashes')
    else if (BUILTIN.includes(id)) error(path, `"${id}" is a built-in role; a person needs another id`)
    const t = table(raw, path)
    if (!t) continue
    unknownKeys(t, ['addresses', 'roles', 'name'], path)
    const written = strList(t, 'addresses', path)
    if (t.addresses === undefined || written?.length === 0) error(`${path}.addresses`, 'is required: at least one address, like "slack:U0TEST" or "github:alice"')
    const addresses: Address[] = []
    for (const [i, raw] of (written ?? []).entries()) {
      const a = normalizeAddress(raw)
      if (!a) { error(`${path}.addresses[${i}]`, `"${raw}" is not an address: use discord:<user id>, slack:<user id>, local:<user id> or github:<login>`); continue }
      const other = owner.get(a)
      if (other && other !== id) error(`${path}.addresses[${i}]`, `${a} already belongs to ${other}: one address, one person`)
      owner.set(a, id)
      addresses.push(a)
    }
    const roles = strList(t, 'roles', path) ?? []
    for (const [i, r] of roles.entries()) {
      if (BUILTIN.includes(r)) error(`${path}.roles[${i}]`, `"${r}" is built in: ${r === 'people' ? 'everyone on the roster' : 'anyone at all'} holds it already`)
      else if (!ID_RE.test(r)) error(`${path}.roles[${i}]`, `role "${r}" must be lowercase letters, digits and dashes`)
    }
    const name = str(t, 'name', path)
    people[id] = { id, addresses, roles, ...(name !== undefined && { name }) }
  }
  const declaredRoles = new Set(Object.values(people).flatMap(p => p.roles))
  // A role named like a person would make a rule's `person` ambiguous.
  for (const role of declaredRoles) if (has(people, role)) error(`people.${role}`, `"${role}" is both a person and a role (${spelledPerson(role)} and ${spelledRole(role)}); rename one`)
  const isRole = (r: string) => BUILTIN.includes(r) || declaredRoles.has(r)
  return { people, isRole }
}
