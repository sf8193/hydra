// The Fleet tab: today across every session, the watched PRs, the usage limits and what is scheduled next.

import { useEffect, useState } from 'preact/hooks'
import { CHECK_WORDS } from '../shared/board-links.js'
import type { FleetResponse, Lane, Turn } from '../shared/web-fleet.js'
import { useHydra } from './hydra.js'

const EVERY_MS = 30_000
const WORDS: Record<Turn, string> = { working: 'Its turn', you: 'Waiting on you', others: 'Waiting on others' }

const span = (ms: number) => { const m = Math.round(ms / 60_000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m` }
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const when = (ms: number) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })

function Track({ lane, from, to }: { lane: Lane; from: number; to: number }) {
  const width = (ms: number) => `width:${(100 * ms) / (to - from)}%`
  let at = from
  const said = lane.segments.map(s => `${WORDS[s.state]} ${clock(s.from)} to ${clock(s.to)}`).join(', ')
  return <div class="track" role="img" aria-label={`${lane.name}: ${said}`}>
    {lane.segments.map(s => {
      const gap = s.from - at
      at = s.to
      return <>{gap > 0 && <span data-s="idle" style={width(gap)} />}<span data-s={s.state} style={width(s.to - s.from)} title={`${WORDS[s.state]}, ${span(s.to - s.from)}`} /></>
    })}
  </div>
}

export function Fleet() {
  const hydra = useHydra()
  const [data, setData] = useState<FleetResponse>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const load = () => { if (!document.hidden) hydra.call<FleetResponse>('/api/fleet').then(r => { setData(r); setFailed(false) }, () => setFailed(true)) }
    load()
    const again = setInterval(load, EVERY_MS)
    document.addEventListener('visibilitychange', load)
    return () => { clearInterval(again); document.removeEventListener('visibilitychange', load) }
  }, [])
  if (!data) return <div class="page"><p class="mute" role="status">{failed ? "Couldn't read the fleet." : 'Reading…'}</p></div>
  const { from, to, lanes, prs, limits, coming } = data
  const waited = lanes.reduce((n, l) => n + l.waitedMs, 0)
  const ticks = Array.from({ length: 4 }, (_, i) => clock(from + ((to - from) * i) / 3))

  return <div class="page">
    {failed && <p class="failed sm" role="alert">Couldn't refresh, so this may be out of date.</p>}
    <div class="head">
      <h1>{!lanes.length ? 'No turns declared today' : waited < 60_000 ? 'No session declared a wait on you today' : `Sessions declared ${span(waited)} waiting on you today`}</h1>
      <div class="key">{(Object.keys(WORDS) as Turn[]).map(t => <span><i class="dot" data-s={t} />{WORDS[t]}</span>)}</div>
    </div>
    {lanes.length > 0 && <div class="lane sm mute" aria-hidden="true"><span /><div class="axis">{ticks.map(t => <span style="white-space:nowrap">{t}</span>)}</div><span class="tot">Waited on you</span></div>}
    {lanes.map(l => <div class="lane" key={`${l.name} ${l.segments[0]!.from}`}>
      <button class="who" onClick={() => hydra.go(`/s/${encodeURIComponent(l.thread)}`)}><span class="em" aria-hidden="true">{l.emoji}</span><span class="sid">{l.name}</span></button>
      <Track lane={l} from={from} to={to} />
      <span class="tot">{l.waitedMs >= 60_000 ? span(l.waitedMs) : ''}</span>
    </div>)}
    <div class="trio">
      {prs.length > 0 && <section><h2>Pull requests</h2>
        {prs.map(p => <div class="watched" key={p.url}>
          <a class="pr" href={p.url} target="_blank" rel="noreferrer noopener">
            <b>{p.number}</b><span>{p.title ?? p.repo}</span><span class="mute sm">{[p.repo, CHECK_WORDS[p.check]].filter(Boolean).join(' · ')}</span>
          </a>
          {p.by.length > 0 && <div class="by sm">{p.by.map(w => <button key={w.name} aria-label={`Chat with ${w.name}`} onClick={() => hydra.go(`/s/${encodeURIComponent(w.thread)}`)}><span aria-hidden="true">{w.emoji}</span> {w.name}</button>)}</div>}
        </div>)}
      </section>}
      {limits.length > 0 && <section><h2>Usage limits</h2>
        {limits.map(l => <div class="lim" key={l.label}>
          <div><span>{l.label}</span><b>{l.percent}%</b></div>
          <div class="track" role="img" aria-label={`${l.percent}% of the ${l.label} used`}><span data-s="working" style={`width:${Math.min(100, l.percent)}%;height:100%`} /></div>
          <span class="mute sm">{l.resets && `resets ${Number.isNaN(Date.parse(l.resets)) ? l.resets : when(Date.parse(l.resets))} · `}as of {when(l.at)}</span>
        </div>)}
      </section>}
      {coming.length > 0 && <section><h2>Coming up</h2>
        {coming.map(j => <div class="job2" key={j.name}><span>{j.name}</span><span class="mute sm">{when(j.at)}</span></div>)}
      </section>}
    </div>
  </div>
}
