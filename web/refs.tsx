// The Linear tickets and Slack threads under Links in a chat's Summary.

import type { PanelResponse } from '../shared/web-api.js'
import { ago } from './age.js'

const since = (at: number): string => `${ago(new Date(at).toISOString())} ago`
const out = (url: string | undefined, text: string) => url?.startsWith('https://') ? <a href={url} target="_blank" rel="noreferrer noopener">{text}</a> : text

export function Refs({ panel: { tickets = [], threads = [] } }: { panel: PanelResponse }) {
  if (!tickets.length && !threads.length) return null
  return <ul>
    {tickets.map(t => <li key={t.url}>
      <span class="mute sm">{t.key}</span>
      <span>{out(t.url, t.title)}<span class="mute sm"><br />{t.status && `${t.status}, `}checked {since(t.at)}</span></span>
    </li>)}
    {threads.map(t => <li key={`${t.place} ${t.url} ${t.at}`}>
      <span class="mute sm">Slack</span>
      <span>{out(t.url, t.people.join(', ') || t.place.replace(/^slack:/, ''))}<span class="mute sm"><br />{t.who}: {t.text}</span></span>
      <span class="mute sm">{since(t.at)}</span>
    </li>)}
  </ul>
}
