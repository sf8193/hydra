// What the Slack and Discord halves of `hydra init` share: the fetch shape and its timeout.

const API_TIMEOUT_MS = 15_000

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export const fetchSignal = (signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([AbortSignal.timeout(API_TIMEOUT_MS), signal]) : AbortSignal.timeout(API_TIMEOUT_MS)
