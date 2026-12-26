// How the page asks a hydra; which one is hydra.ts's to say.

/** Hydra answered that it will not. Any other failure says nothing about whether it did. */
export class Refused extends Error {
  /** `off`: it will not have this device at all. */
  constructor(message: string, readonly status: number, readonly off = false) { super(message) }
}

/** The request never got an answer: no signal, or hydra is not up. */
export class Unreachable extends Error {
  /** `status`: of an answer that came from in front of hydra, or from a hydra not yet ready. */
  constructor(readonly status?: number) { super('hydra is not reachable') }
}

/** Made by a hydra (hydra.ts), so a bare path asks no one. */
export type Url = string & { readonly url: unique symbol }

export async function request<T>(url: Url, body?: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, body ? { method: 'POST', signal, /* a tap must still arrive as the page is put away */ keepalive: url.endsWith('/act'), ...(body instanceof Blob ? { headers: { 'content-type': 'application/octet-stream' }, body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) } : { signal })
    .catch(() => { throw new Unreachable() })
  const out = await res.json().catch(() => undefined)
  // A body past the limit is turned away before anything reads it, so it has no words of its own.
  if (res.status === 413) throw new Refused('it is too long', res.status)
  const off = res.status === 403 && !!out?.off
  // Taken off the list of the hydra this page came from: its own page for that clears what this device kept.
  if (off && url.startsWith('/')) location.reload()
  if (!res.ok && out?.error) throw new Refused(out.error, res.status, off)
  // What stands in front of a hydra that is down answers for it, in no words of hydra's.
  if (res.status >= 502 && res.status <= 504) throw new Unreachable(res.status)
  if (!res.ok || out === undefined) throw new Error(`hydra answered ${res.status}`)
  return out as T
}

/** What the panel's reads answer when no session runs; any other failure may pass. */
export const noSession = (err: unknown) => err instanceof Refused && err.status === 404
