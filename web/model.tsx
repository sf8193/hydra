// The model menu: Settings' default, and the one Home's box starts with this once.

import { useEffect, useState } from 'preact/hooks'
import type { ModelChoices, SettingsResponse } from '../shared/web-settings.js'
import { useHydra } from './hydra.js'

export function ModelSelect({ value, choices, pick }: { value: string; choices: ModelChoices; pick: (model: string) => void }) {
  return <select class="model" aria-label="Model" value={value} onChange={e => pick(e.currentTarget.value)}>
    {!choices.some(g => g.models.includes(value)) && <option value={value}>{value}</option>}
    {choices.map(g => <optgroup key={g.engine} label={g.engine}>{g.models.map(m => <option key={m} value={m}>{m}</option>)}</optgroup>)}
  </select>
}

/** `model`: the one picked, undefined while it is the default. Nothing is shown where the list can't be read. */
export function StartModel({ model, pick }: { model: string | undefined; pick: (model: string | undefined) => void }) {
  const hydra = useHydra()
  const [read, setRead] = useState<SettingsResponse['model']>()
  useEffect(() => { hydra.call<SettingsResponse>('/api/settings').then(s => setRead(s.model), () => {}) }, [hydra])
  return read ? <ModelSelect value={model ?? read.now} choices={read.choices} pick={m => pick(m === read.now ? undefined : m)} /> : null
}
