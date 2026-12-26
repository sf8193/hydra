// The switch between hydras, at the top of the sessions. With one hydra there is none.

import type { Hydra } from './hydra.js'

/** What the page knows of one. `known`: its board was read, now or before, or could not be. `readAt`: when it answered, since the page loaded. */
export type Facts = { asks: number; lost: boolean; known: boolean; readAt?: number; /** It will not have this device. */ refused?: true }

export function Switch({ hydras, facts, current }: { hydras: readonly Hydra[]; facts: Record<string, Facts>; current: Hydra }) {
  if (hydras.length < 2) return null
  return <div class="hydras" role="group" aria-label="Hydra">
    {hydras.map(h => {
      const { asks = 0, lost = false } = facts[h.name] ?? {}
      return <button key={h.name} class={h === current ? 'on' : ''} aria-pressed={h === current} onClick={() => h.go('/home')}>
        <span>{h.name}</span>{asks > 0 && <span class="count" aria-label={`${asks} need you`}>{asks}</span>}{lost && <span class="sm off">Offline</span>}
      </button>
    })}
  </div>
}
