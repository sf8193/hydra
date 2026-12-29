// The switch between hydras, at the top of the sessions. With one hydra there is none; from three on it is a list that opens.

import type { Hydra } from './hydra.js'

/** What the page knows of one. `known`: its board was read, now or before, or it could not be reached. `fresh`: its board was read since the page loaded. */
export type Facts = { asks: number; lost: boolean; known: boolean; fresh?: boolean; voice?: boolean; /** It will not have this device. */ refused?: true }

/** As many as fit side by side. */
const SIDE_BY_SIDE = 2

export function Switch({ hydras, facts, current }: { hydras: readonly Hydra[]; facts: Record<string, Facts>; current: Hydra }) {
  if (hydras.length < 2) return null
  const listed = hydras.length > SIDE_BY_SIDE
  const each = hydras.map(h => {
    const { asks = 0, lost = false } = facts[h.name] ?? {}
    return <button key={h.name} class={h === current ? 'on' : ''} aria-pressed={h === current} onClick={() => h.go('/home')} {...(listed && { popovertarget: 'hydras', popovertargetaction: 'hide' })}>
      <span>{h.name}</span>{asks > 0 && <span class="count" aria-label={`${asks} need you`}>{asks}</span>}{lost && <span class="sm off">Offline</span>}
    </button>
  })
  if (!listed) return <div class="hydras" role="group" aria-label="Hydra">{each}</div>
  const elsewhere = hydras.reduce((n, h) => n + (h === current ? 0 : facts[h.name]?.asks ?? 0), 0)
  // The browser's own popover: it closes on Escape and on a tap outside, and gives the focus back.
  return <div class="hydras">
    <button class="pick" popovertarget="hydras"><span>{current.name}</span><span aria-hidden="true">▾</span>
      {elsewhere > 0 && <span class="count">{elsewhere}<span class="far"> elsewhere</span></span>}</button>
    <div id="hydras" popover="auto" role="group" aria-label="Hydra">{each}</div>
  </div>
}
