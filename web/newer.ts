// A page open since before an update, on a phone for days, loads itself again once hydra serves a newer one.

const TRIED = 'hydra.reloaded'
const mine = () => document.querySelector<HTMLMetaElement>('meta[name=hydra-page]')?.content

/** `served`: the page its own hydra serves now. Never under someone's typing, and once for each version, so a kept old page cannot loop. */
export async function loadNewer(served: string | undefined): Promise<void> {
  if (!served || !mine() || served === mine() || sessionStorage.getItem(TRIED) === served) return
  const busy = () => { const at = document.activeElement; return document.hidden || ((at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) && !!at.value) }
  if (busy()) return
  // Fetched first: the worker keeps what comes, so a reload on a weak signal cannot bring the old page back.
  const page = await fetch('/').then(r => r.text(), () => '')
  if (!page.includes(served) || busy()) return
  sessionStorage.setItem(TRIED, served)
  location.reload()
}
