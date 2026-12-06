import { noSuchApp } from './pins.js'
import { bareOf, readTarget } from '../shared/target-kind.js'
import { readValue, spelledApp } from '../shared/value-kind.js'
import { isEvery, parsePlace, type Person, type Place, type SlackApp, type Specialist } from './types.js'
import { has, type Readers } from './readers.js'

// Readers for a value that names something declared elsewhere in hydra.toml: a place, a person, a role, an app, a target.
export const MAIN_TARGET = 'main'

/** What the later sections read a value with: places, people, roles, apps and targets, each checked against what this file declares. */
export function makeValues(r: Readers, people: Record<string, Person>, isRole: (role: string) => boolean, slackApps: Record<string, SlackApp>) {
  const { error } = r

  // A place's string, read by `parsePlace`, and its refs checked against what this file declares.
  const place = (raw: string, path: string): Place | undefined => {
    const r = parsePlace(raw)
    if (!r.ok) {
      // A bare `slack:dm` named no app: with several declared, say which.
      const apps = Object.keys(slackApps)
      error(path, raw === 'slack:dm' && apps.length > 1 ? `${r.error} (this file declares ${apps.join(', ')}: slack:app-dm:<one of them>)` : r.error)
      return undefined
    }
    const p = r.place
    if (p.platform === 'slack' && p.kind === 'person-dm' && !isEvery(p)) {
      // A DM with a person is found by their Slack address, so the person must be declared and have one.
      if (!has(people, p.ref)) { error(path, `"${raw}": ${p.ref} is not a person: declare [people.${p.ref}]`); return undefined }
      if (!people[p.ref].addresses.some(a => a.startsWith('slack:'))) { error(path, `"${raw}": ${p.ref} has no slack: address; add one to people.${p.ref}.addresses`); return undefined }
    }
    if (p.platform === 'slack' && p.kind === 'app-dm' && !isEvery(p) && !Object.hasOwn(slackApps, p.ref)) {
      error(path, `"${raw}": ${noSuchApp(p.ref, Object.keys(slackApps))}`)
      return undefined
    }
    return p
  }


  // --- named values --------------------------------------------------------------------------------------------------
  // A value that names a person, a role or an app says its kind: `person:alice`, `role:finance`, `app:sales`. The reader is shared/value-kind.ts,
  // as `hydra route` reads it; the loaded config holds the bare name, which routing compares with. A person and a role never share a name (above).
  const noRole = (r: string, key = '') => `no one holds the role "${r}": ${key}give a person that role in [people.<id>] roles`
  /** A role someone holds, or a built-in one: `role:<name>`. For a key that lists roles only (`reachable_by`). */
  const roleValue = (raw: string, path: string): string | undefined => {
    const r = readValue(raw, ['role'])
    if (!r.ok) { error(path, r.error); return undefined }
    if (!isRole(r.name)) { error(path, noRole(r.name, 'reachable_by lists roles, so ')); return undefined }
    return r.name
  }
  /** A person from `[people]` or a role someone holds: `person:<id>` or `role:<name>`. For a rule's `person`. */
  const whoValue = (raw: string, path: string): string | undefined => {
    const r = readValue(raw, ['person', 'role'])
    if (!r.ok) { error(path, r.error); return undefined }
    if (r.kind === 'person' && !has(people, r.name)) { error(path, `"${raw}" is not a person: declare [people.${r.name}]`); return undefined }
    if (r.kind === 'role' && !isRole(r.name)) { error(path, noRole(r.name)); return undefined }
    return r.name
  }
  /** A declared Slack app: `app:<id>`. */
  const appValue = (raw: string, path: string): string | undefined => {
    const r = readValue(raw, ['app'])
    if (!r.ok) { error(path, r.error); return undefined }
    if (!Object.hasOwn(slackApps, r.name)) { error(path, noSuchApp(r.name, Object.keys(slackApps))); return undefined }
    return r.name
  }
  const appList = (l: readonly string[]) => l.map(spelledApp).join(', ')

  return { place, roleValue, whoValue, appValue, appList }
}
export type Values = ReturnType<typeof makeValues>

/** A target value says its kind: `main` (never declared) or `specialist:<name>`. */
export function makeTargetOf(r: Readers, specialists: Record<string, Specialist>) {
  const { error } = r

  // A target value says its kind: `main` (the built-in specialist: never declared) or `specialist:<name>` (declared here).
  // Read by `readTarget`, as delivery and the CLI read it; the loaded config holds the bare form (`main`, a specialist's id), which is what routing and the schedules compare against.
  const targetOf = (raw: string, path: string, owner: 'rule' | 'schedule' | 'router'): string | undefined => {
    const r = readTarget(raw, id => has(specialists, id))
    if (!r.ok) { error(path, r.error ?? `no specialist "${r.undeclared}": declare [specialists.${r.undeclared}], or use main`); return undefined }
    if (r.ref.kind === 'thread') { error(path, `"${raw}" is a thread, and ${owner === 'router' ? "an app's router" : `a ${owner}'s target`} is main or a declared specialist: declare a specialist for that thread, and write specialist:<name>`); return undefined }
    return bareOf(r.ref)
  }
  return targetOf
}
