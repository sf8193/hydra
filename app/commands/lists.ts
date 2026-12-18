// `watches` and `decisions`: the two commands that list what is open, each answered by its own module.
import type { InboundMessage } from '../../gateways/gateway.js'
import { handleWatchesIntercept } from './watch.js'
import { handleDecisionsIntercept } from './decisions.js'

const LISTS = { watches: handleWatchesIntercept, decisions: handleDecisionsIntercept }
export type ListAsked = keyof typeof LISTS

/** The list a message asks for: `watches` or `decisions`, with or without a leading slash, in any case; undefined for anything else. */
export function listAsked(content: string): ListAsked | undefined {
  return content.match(/^\/?(watches|decisions)\s*$/i)?.[1].toLowerCase() as ListAsked | undefined
}

/** Answers a message that asks for a list; false when it asks for none, so the router goes on. */
export function handleWatchesOrDecisionsIntercept(msg: InboundMessage): boolean {
  const list = listAsked(msg.content)
  if (list) void LISTS[list](msg)
  return list !== undefined
}
