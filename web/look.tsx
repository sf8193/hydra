// Settings, "Look": Auto follows the device; Light and Dark force it (style/contract.css). One choice a device, for every hydra in the
// switch. The page reads it before its first paint and when another tab changes it (build.ts).

import { useEffect, useState } from 'preact/hooks'
import { deviceKey, keep, recall } from './stored.js'

const chosen = () => recall<string>(deviceKey('look'), () => localStorage) ?? 'auto'

export function Look() {
  const [look, set] = useState(chosen)
  useEffect(() => { const read = () => set(chosen()); addEventListener('storage', read); return () => removeEventListener('storage', read) }, [])
  return <section><h2>Look</h2>
    <div class="line2"><select aria-label="Look" value={look} onChange={e => { const v = e.currentTarget.value; keep(deviceKey('look'), v, () => localStorage); document.documentElement.dataset.theme = v; set(v) }}>
      <option value="auto">Auto</option><option value="light">Light</option><option value="dark">Dark</option>
    </select></div>
  </section>
}
