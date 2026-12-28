// A page open since before an update, on a phone for days, loads itself again once hydra serves a newer one.

const TRIED = 'hydra.reloaded'
const mine = () => document.querySelector<HTMLMetaElement>('meta[name=hydra-page]')?.content

/** A reload the person asked for: the next served page is shown even if its mark is one this tab already loaded itself. */
export function reloadNow(): void {
  try { sessionStorage.removeItem(TRIED) } catch {}
  location.reload()
}

/** `served`: the page its own hydra serves now. Never under someone's typing, and once for each version, so a kept old page cannot loop. */
export async function loadNewer(served: string | undefined): Promise<void> {
  if (!served || !mine() || served === mine()) return
  try { if (sessionStorage.getItem(TRIED) === served) return } catch { return }
  const busy = () => { const at = document.activeElement; return document.hidden || ((at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) && !!at.value) }
  if (busy()) return
  // Bypass the worker's kept page and HTTP cache; sw.js commits the update or 403 eviction before resolving.
  const page = await fetch('/', { cache: 'no-store' }).then(r => r.text()).catch(() => '')
  if (!page.includes(`content="${served}"`) || busy()) return
  try { sessionStorage.setItem(TRIED, served) } catch { return }
  location.reload()
}
