// Settings: the computers in the switch and this phone's alerts (the page's own hydra), and the name and icon, model and restart of the one on screen.

import { useEffect, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { DEFAULT_WEB_NAME } from '../shared/constants.js'
import type { ComputersRequest, SettingsResponse } from '../shared/web-settings.js'
import { Copy } from './copy.js'
import { HOME, useHydra, type Hydra } from './hydra.js'
import { squareIcon } from './icon-file.js'
import { BUILT_IN_ICONS, choicePath, NAME_MAX, versioned, type BuiltInIcon } from '../shared/web-look.js'
import { Look } from './look.js'
import { reloadNow } from './newer.js'
import type { useAlerts } from './alerts.js'

/** How often, and for how long, a restarting hydra is asked whether it is back. */
const ASK_MS = 2_000
const RESTART_MS = 180_000

/** One hydra's settings, with every change read back. `error`: what the last request was refused with. */
function useSettings(hydra: Hydra) {
  const [data, setData] = useState<SettingsResponse>()
  const [error, setError] = useState<string>()
  const [restarting, setRestarting] = useState<number>()
  const read = () => hydra.call<SettingsResponse>('/api/settings').then(d => { setData(d); return d })
  useEffect(() => { read().catch((e: Error) => setError(e.message)) }, [hydra])
  const post = async (path: string, body: object) => {
    setError(undefined)
    try { await hydra.call(path, body); await read(); return true } catch (e) { setError((e as Error).message); return false }
  }
  const restart = async () => {
    // Before the request, which waits on the dry run: a second tap must find the button gone.
    setRestarting(data!.since)
    if (!await post('/api/settings/restart', {})) setRestarting(undefined)
  }
  useEffect(() => {
    if (restarting === undefined) return
    const started = nowMs()
    /** The old run still answered the last time it was asked. */
    let old = false
    const again = setInterval(() => read().then(d => {
      // A new start time is the new run. The page it serves may differ, so it is loaded again.
      if (d.since !== restarting) location.reload()
      old = true
    }, () => { old = false }).finally(() => {
      if (nowMs() - started > RESTART_MS) { setRestarting(undefined); setError(old ? 'It did not restart. Its log says why.' : "It hasn't come back. Check it on its computer.") }
    }), ASK_MS)
    return () => clearInterval(again)
  }, [restarting])
  return { data, error, post, restart, restarting: restarting !== undefined }
}

/** The keyboard goes to the restart question, at Cancel: it can be asked from ⌘K, and a second Enter must not restart. */
const focus = (button: HTMLButtonElement | null) => button?.focus()

const keyCommand = (computer: string) => `hydra web key | ssh <${computer}> hydra web key --set`

/** `here`: the screen is the page's own hydra, so its Restart is below. */
function Computers({ own, here }: { own: ReturnType<typeof useSettings>; here: boolean }) {
  const [name, setName] = useState(''), [address, setAddress] = useState('')
  const [added, setAdded] = useState<string>(), [removing, setRemoving] = useState<string>()
  const data = own.data!
  const change = (body: ComputersRequest) => own.post('/api/settings/computers', body)
  const lines = `[gateways.web]\npages = ["${data.here ?? "https://<this computer's Tailscale address>"}"]\ntailscale_devices = ${JSON.stringify(data.devices)}`
  return <section><h2>Computers</h2>
    {own.error && <p class="failed sm" role="alert">{own.error}</p>}
    <div class="line2"><span>{HOME.name} <span class="mute sm">this one</span></span></div>
    {data.computers.map(c => <div class="line2" key={c.address}><span>{c.name} <span class="mute sm">{c.address}</span></span>
      {removing === c.address
        ? <><button class="btn" onClick={() => { setRemoving(undefined); void change({ remove: c.address }) }}>Yes, remove</button><button class="btn" onClick={() => setRemoving(undefined)}>Keep</button></>
        : <button class="btn" aria-label={`Remove ${c.name}`} onClick={() => setRemoving(c.address)}>Remove</button>}
    </div>)}
    <form class="line2" onSubmit={e => { e.preventDefault(); void change({ add: { name, address } }).then(ok => { if (ok) { setAdded(name); setName(''); setAddress('') } }) }}>
      <input aria-label="Name" placeholder="Name" value={name} onInput={e => setName(e.currentTarget.value)} />
      <input aria-label="Address" placeholder="https://mac.tail1234.ts.net" value={address} onInput={e => setAddress(e.currentTarget.value)} />
      <button class="btn" disabled={!name.trim() || !address.trim()}>Add</button>
    </form>
    {added && <><p>Now, on {added}: put these in its hydra.toml and restart it.</p><div class="copied"><pre class="sm">{lines}</pre><Copy text={lines} what="the settings lines" /></div>
      <p>Then send it this computer's alert key, with its web hydra stopped:</p><div class="copied"><pre class="sm">{keyCommand(added)}</pre><Copy text={keyCommand(added)} what="the command" /></div></>}
    {!data.login && data.computers.length > 0 && <p role="status">The switch needs tailscale_login in hydra.toml.</p>}
    {data.restartNeeded && <p role="status">The switch changes after a restart{here ? ', below' : ` of ${HOME.name}, from its settings`}.</p>}
    <p class="mute sm">Who may come in is set in hydra.toml, not here. Login: {data.login ?? 'none'}. Devices: {data.devices.join(', ') || 'none'}.</p>
  </section>
}

/** The name and icon the app shows for the hydra on screen. On the page's own hydra the page loads again after a change, as its title, sidebar and tab icon are set at load. */
function Identity({ shown, hydra, identity }: { shown: ReturnType<typeof useSettings>; hydra: Hydra; identity: NonNullable<SettingsResponse['look']> }) {
  const { name, iconVersion, builtIn } = identity
  const [typed, setTyped] = useState(name)
  const [failed, setFailed] = useState<string>()
  const [saved, setSaved] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  useEffect(() => setTyped(name), [name])
  const clear = () => { setFailed(undefined); setSaved(false) }
  const change = async (body: object) => {
    clear()
    if (!await shown.post('/api/settings/look', body)) return
    if (hydra.home) reloadNow()
    else setSaved(true)
  }
  /** The page loads again after it, so a name typed and not yet saved goes with it. */
  const setIcon = (icon: string | { builtIn: BuiltInIcon }) => change({ ...(typed.trim() && typed.trim() !== name && { name: typed.trim() }), icon })
  const pick = async (file: File | undefined) => {
    clear()
    if (file) try { await setIcon(await squareIcon(file)) } catch (e) { setFailed((e as Error).message) }
  }
  return <section><h2>Name and icon{!hydra.home && `, on ${hydra.name}`}</h2>
    <div class="line2 name-row">
      <input aria-label="Name" value={typed} onInput={e => { const cut = [...e.currentTarget.value].slice(0, NAME_MAX).join(''); e.currentTarget.value = cut; setTyped(cut); clear() }} />
      <button class="btn pri" disabled={!typed.trim() || typed.trim() === name} onClick={() => void change({ name: typed.trim() })}>Save</button>
    </div>
    <div class="line2 icon-row">
      {/* Buttons, not radios: an arrow key would set each one it passes, and load the page again. A hydra that names none in use takes none. */}
      {builtIn !== undefined && <div class="icons" role="group" aria-label="Icon">
        {BUILT_IN_ICONS.map(icon => <button key={icon} type="button" class="icon-btn" aria-pressed={builtIn === icon} onClick={() => void setIcon({ builtIn: icon })}>
          <img class="app-icon" src={choicePath(icon)} alt="" width="48" height="48" /><span class="sm">{icon[0]!.toUpperCase() + icon.slice(1)}</span></button>)}
        {builtIn === null && <button type="button" class="icon-btn" aria-pressed title="Upload another image" onClick={() => fileRef.current?.click()}>
          <img class="app-icon" src={hydra.url(versioned('/icon.png', iconVersion))} alt="" width="48" height="48" /><span class="sm">Yours</span></button>}
      </div>}
      <button type="button" class="btn" onClick={() => fileRef.current?.click()}>Upload image</button>
      {(name !== DEFAULT_WEB_NAME || iconVersion) && <button class="btn" onClick={() => void change({ name: null, icon: null })}>Use the default</button>}
    </div>
    <input ref={fileRef} type="file" accept="image/*" hidden onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; void pick(file) }} />
    {failed && <p class="failed sm" role="alert">{failed}</p>}
    {saved && <p class="sm" role="status">Saved.</p>}
    {builtIn === null && <p class="mute sm">Picking one of hydra's icons removes yours.</p>}
    <p class="mute sm">The icon is also the browser tab's. An app already on a Home Screen may keep its old name and icon until it is added again.{!hydra.home && ` A name set here shows on ${hydra.name}'s own page.`}</p>
  </section>
}

function Alerts({ phone, on }: { phone: ReturnType<typeof useAlerts>['phone']; on: boolean }) {
  const [said, setSaid] = useState('')
  return <section><h2>Alerts on this phone</h2>
    {!phone.here ? <p class="mute">Alerts are turned on from the phone, in the app on its Home Screen.</p>
      : !phone.turnOn ? !phone.why && <p class="mute">This hydra sends no alerts.</p>
      : <div class="line2"><span>{on ? 'On' : 'Off'}</span>
        {on ? <><button class="btn" onClick={() => void HOME.call('/api/push/test', {}).then(() => setSaid('Sent. If nothing arrives, look for hydra in the phone\'s notification settings, and check Focus or Do Not Disturb.'), (e: Error) => setSaid(e.message))}>Send a test alert</button><button class="btn" onClick={phone.turnOff}>Turn off</button></>
          : <button class="btn pri" onClick={phone.turnOn}>Turn on</button>}
      </div>}
    {phone.why && <p role="status">{phone.why}</p>}
    {said && <p role="status">{said}</p>}
  </section>
}

export function Settings({ alerts, on, working, asked, setAsked }: { alerts: ReturnType<typeof useAlerts>['phone']; on: boolean; working: number; /** Restart was pressed: it asks once more. */ asked: boolean; setAsked: (asked: boolean) => void }) {
  const hydra = useHydra()
  const shown = useSettings(hydra)
  // Its own reading even on the page's own hydra, so what one part is refused is said in that part.
  const home = useSettings(HOME)
  // Leaving takes the question back.
  useEffect(() => () => setAsked(false), [])
  const data = shown.data
  return <div class="page settings">
    {home.data ? <Computers own={home} here={hydra.home} /> : home.error && <p class="failed sm" role="alert">{home.error}</p>}
    <Alerts phone={alerts} on={on} />
    <Look />
    {shown.error && <p class="failed sm" role="alert">{!hydra.home && `${hydra.name}: `}{shown.error}</p>}
    {!data ? <p class="mute" role="status">{shown.error ? '' : 'Reading…'}</p> : <>
      <section><h2>New sessions start with{!hydra.home && `, on ${hydra.name}`}</h2>
        <div class="line2"><select aria-label="Model" value={data.model.now} onChange={e => void shown.post('/api/settings/model', { model: e.currentTarget.value })}>
          {!data.model.choices.some(g => g.models.includes(data.model.now)) && <option value={data.model.now}>{data.model.now}</option>}
          {data.model.choices.map(g => <optgroup key={g.engine} label={g.engine}>{g.models.map(m => <option key={m} value={m}>{m}</option>)}</optgroup>)}
        </select></div>
      </section>
      {data.look && <Identity key={hydra.name} shown={shown} hydra={hydra} identity={data.look} />}
      <section><h2>{hydra.home ? 'Hydra' : `Hydra on ${hydra.name}`}</h2>
        <p>{data.version ? `Version ${data.version}, running` : 'Running'} since {new Date(data.since).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.
          {` The background check is ${data.watched ? 'on' : 'off'}.`}</p>
        <div class="line2">{shown.restarting ? <span role="status">Restarting… this page loads again when it is back.</span>
          : asked ? <><span>{working === 1 ? '1 session is' : `${working} sessions are`} working. Restart?</span><button class="btn pri" onClick={() => { setAsked(false); void shown.restart() }}>Yes, restart</button><button ref={focus} class="btn" onClick={() => setAsked(false)}>Cancel</button></>
          : <button class="btn" onClick={() => setAsked(true)}>Restart</button>}</div>
      </section>
    </>}
  </div>
}
