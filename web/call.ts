// How the page asks a hydra; which one is hydra.ts's to say.

/** Hydra answered that it will not. Any other failure says nothing about whether it did. */
export class Refused extends Error {
  /** `off`: it will not have this device at all. `body`: the whole answer, where a refusal says more than why. */
  constructor(message: string, readonly status: number, readonly off = false, readonly body?: Record<string, unknown>) { super(message) }
}

/** The request never got an answer: no signal, or hydra is not up. */
export class Unreachable extends Error {
  /** `status`: of an answer that came from in front of hydra, or from a hydra not yet ready. */
  constructor(readonly status?: number) { super('hydra is not reachable') }
  /** It did not go. A lost or timed-out answer says nothing. */
  get unsent(): boolean { return this.status === 502 || this.status === 503 }
}

/** Made by a hydra (hydra.ts), so a bare path asks no one. */
export type Url = string & { readonly url: unique symbol }

/** A write of the reader as the page is put away. A browser refuses to keep alive more than 64 KiB, and a character can be four bytes. */
const putAway = (url: Url, body: object) => url.endsWith('/reader') && document.hidden && JSON.stringify(body).length < 16_000

const fetched = (url: Url, body?: object, signal?: AbortSignal) =>
  fetch(url, body ? { method: 'POST', signal, /* a tap, or what was typed, must still arrive as the page is put away */ keepalive: url.endsWith('/act') || putAway(url, body), ...(body instanceof Blob ? { headers: { 'content-type': 'application/octet-stream' }, body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) } : { signal })
    .catch(() => { throw new Unreachable() })

export const request = async <T>(url: Url, body?: object, signal?: AbortSignal): Promise<T> => answerOf<T>(await fetched(url, body, signal))

/** A read that says what it holds: undefined when that still stands (304). */
export async function requestIfChanged<T>(url: Url, signal?: AbortSignal): Promise<T | undefined> {
  const res = await fetched(url, undefined, signal)
  return res.status === 304 ? undefined : answerOf<T>(res)
}

async function answerOf<T>(res: Response): Promise<T> {
  const out = await res.json().catch(() => undefined)
  if (!res.ok && out?.error) throw new Refused(out.error, res.status, !!out.off, out)
  // Otherwise, a body past the limit is turned away before anything reads it, so it has no words of its own.
  if (res.status === 413) throw new Refused('it is too long', res.status)
  // What stands in front of a hydra that is down answers for it, in no words of hydra's.
  if (res.status >= 502 && res.status <= 504) throw new Unreachable(res.status)
  if (!res.ok || out === undefined) throw new Error(`hydra answered ${res.status}`)
  return out as T
}

/** What the panel's reads answer when no session runs; any other failure may pass. */
export const noSession = (err: unknown) => err instanceof Refused && err.status === 404
