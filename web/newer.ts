// A page open since before an update, on a phone for days, loads itself again once hydra serves a newer one.

const TRIED = 'hydra.reloaded'
const mine = () => document.querySelector<HTMLMetaElement>('meta[name=hydra-page]')?.content

/** `served`: the page its own hydra serves now. Never under someone's typing, and once for each version, so a kept old page cannot loop. */
export function loadNewer(served: string | undefined): void {
  if (!served || !mine() || served === mine() || sessionStorage.getItem(TRIED) === served) return
  const at = document.activeElement
  if (document.hidden || ((at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) && at.value)) return
  sessionStorage.setItem(TRIED, served)
  location.reload()
}
