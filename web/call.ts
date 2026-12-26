// How the page asks a hydra; which one is hydra.ts's to say.

/** Hydra answered that it will not. Any other failure says nothing about whether it did. */
export class Refused extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

/** The request never got an answer: no signal, or hydra is not up. */
export class Unreachable extends Error {
  constructor() { super('hydra is not reachable') }
}

/** Made by a hydra (hydra.ts), so a bare path asks no one. */
export type Url = string & { readonly url: unique symbol }

export async function request<T>(url: Url, body?: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, body ? { method: 'POST', signal, ...(body instanceof Blob ? { headers: { 'content-type': 'application/octet-stream' }, body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) } : { signal })
    .catch(() => { throw new Unreachable() })
  const out = await res.json().catch(() => undefined)
  // A body past the limit is turned away before anything reads it, so it has no words of its own.
  if (res.status === 413) throw new Refused('it is too long', res.status)
  if (!res.ok && out?.error) throw new Refused(out.error, res.status)
  if (!res.ok || out === undefined) throw new Error(`hydra answered ${res.status}`)
  return out as T
}

/** What the panel's reads answer when no session runs; any other failure may pass. */
export const noSession = (err: unknown) => err instanceof Refused && err.status === 404
