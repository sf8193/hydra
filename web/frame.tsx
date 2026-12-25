// The parts around a screen: the sessions on the side, the tabs, and a session's header.

import type { Row } from './tree.js'

export const TABS = [['home', 'Home'], ['fleet', 'Fleet'], ['decisions', 'Decisions'], ['office', 'Office']] as const

export function Sidebar({ rows, slim, toggle, current, main, openMain, open }: {
  rows: Row[]; slim: boolean; toggle: () => void
  /** The sessionId of the open session, or 'main'. */
  current: string | undefined
  main: boolean; openMain: () => void; open: (row: Row) => void
}) {
  return <nav class={slim ? 'side slim' : 'side'} aria-label="Sessions">
    <div class="brand"><span>hydra</span><button aria-label={slim ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!slim} onClick={toggle}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 3.5h13v11h-13zM7 3.5v11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
    </button></div>
    {main && <button class={current === 'main' ? 'row on' : 'row'} aria-current={current === 'main'} title="main" onClick={openMain}>
      <span class="em" aria-hidden="true">🐉</span><span class="sid">main</span>
    </button>}
    {rows.map(r => <button key={r.s.sessionId} class={current === r.s.sessionId ? 'row on' : 'row'} aria-current={current === r.s.sessionId}
      style={`--_depth:${r.depth}`} title={r.s.name} onClick={() => open(r)}>
      <span class="em" aria-hidden="true">{r.s.emoji}</span><span class="sid">{r.s.name}</span>
      <span class="dot end" data-s={r.mark} role="img" aria-label={r.status} />
    </button>)}
  </nav>
}

export function Tabs({ current, asks, open, questions }: { current: string | undefined; asks: number; open: (tab: string) => void; questions: () => void }) {
  return <nav class="tabs" aria-label="Views">
    {TABS.map(([id, label]) => <div class={current === id ? 'tab on' : 'tab'}>
      <button class="t" aria-current={current === id ? 'page' : undefined} onClick={() => open(id)}>
        <span>{label}</span>{id === 'home' && asks > 0 && <span class="count">{asks}</span>}
      </button>
      {/* On a phone the number is a button of its own, to the question screen (layout.css). */}
      {id === 'home' && asks > 0 && <button class="toturn" aria-label={`${asks} need you, one at a time`} onClick={questions}><span class="count">{asks}</span></button>}
    </div>)}
  </nav>
}

export function SessionHeader({ name, title, cur, kin, others, open, back }: {
  name: string; title: string; cur: Row | undefined
  kin: (readonly [string, Row])[]
  /** How many other sessions need the operator: the one thing a phone's session screen still says about them. */
  others: number
  open: (row: Row) => void; back: () => void
}) {
  return <header class="bar">
    <button class="back" aria-label={others ? `All sessions, ${others} other${others === 1 ? ' needs' : 's need'} you` : 'All sessions'} onClick={back}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11 4l-5 5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
      {others > 0 && <span class="count" aria-hidden="true">{others}</span>}
    </button>
    <div class="ttl">
      <h1>{title}</h1>
      <div class="kin sm">
        <span class="mute">{cur ? `${cur.s.emoji} ${name}` : name}</span>
        {kin.map(([label, r]) => <><span class="mute">{label}</span><button onClick={() => open(r)}>{r.s.emoji} {r.s.name}</button></>)}
      </div>
    </div>
    {cur && <div class="next"><span class="st"><i class="dot" data-s={cur.mark} />{cur.status}</span></div>}
  </header>
}
