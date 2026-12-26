// Decisions: what the operator decided, and the rules sessions have acted on.

import { useEffect, useState } from 'preact/hooks'
import type { DecisionsResponse } from '../shared/web-api.js'
import { ago } from './age.js'
import { useHydra } from './hydra.js'

type Call = DecisionsResponse['calls'][number]

export function Decisions({ changed, open }: {
  /** A question answered changes what waits. */
  changed: string
  open: (c: Call) => void
}) {
  const hydra = useHydra()
  const [data, setData] = useState<DecisionsResponse>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let old = false
    hydra.call<DecisionsResponse>('/api/decisions').then(
      res => { if (!old) { setData(res); setFailed(false) } },
      () => { if (!old) setFailed(true) })
    return () => { old = true }
  }, [changed])

  const guessed = data?.calls.filter(c => c.hit !== undefined) ?? []
  return <div class="page decisions">
    <div class="head"><h1>{guessed.length ? `Hydra guessed ${guessed.filter(c => c.hit).length} of ${guessed.length} answers` : 'Decisions'}</h1></div>
    {failed && <p role="alert">Couldn't read the decisions.</p>}
    {!data ? !failed && <p class="mute">Reading…</p> : <div class={data.rules.length ? 'split' : undefined}>
      <section>
        <h2>What you wrote back</h2>
        {!data.calls.length && <p class="mute">Nothing yet. A question a session asks you shows here once you answer it.</p>}
        {data.calls.map(c => <button key={c.id} class="call" onClick={() => open(c)}>
          <span class="em" aria-hidden="true">{c.emoji}</span>
          <span class="said"><span class="q">{c.question}</span><b>{c.answer}</b></span>
          <span class="mute sm guess">{c.hit !== undefined && (c.hit ? 'guessed it' : 'guessed wrong')}</span>
          <span class="mute sm age"><span class="vh">{c.session}, </span>{ago(c.at)}</span>
        </button>)}
      </section>
      {data.rules.length > 0 && <section>
        <h2>Rules sessions acted on</h2>
        {data.rules.map(r => <div class="rule" key={r.text}>
          <div>{r.text}</div>
          <div class="mute sm">{r.file ? `${r.file}, ` : ''}used {r.uses} time{r.uses === 1 ? '' : 's'}</div>
        </div>)}
      </section>}
    </div>}
  </div>
}
