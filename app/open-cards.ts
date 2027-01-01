import { STATE_DIR } from '../infra/config.js'
import { openCards } from '../infra/decision-log.js'
import { cardsByThread, type CardsByThread } from '../infra/home-status.js'
import { decisionsEnabled } from '../infra/hydra-config.js'

/** The decision cards open now, by thread: the decision log's open-cards index (infra/decision-log.ts: it reads no file unless the log changed). A log that cannot be read (readLog
 *  throws on anything but a missing file) leaves the board, `hydra list` and `list_sessions` working, with no card shown: said once. */
let cardsUnreadable = false
export function readCards(now: number): CardsByThread {
  if (!decisionsEnabled()) return new Map()   // off: no card is drawn, no log is read
  try {
    const cards = cardsByThread(openCards(STATE_DIR, now))
    cardsUnreadable = false
    return cards
  } catch (e) {
    if (!cardsUnreadable) process.stderr.write(`daemon: decision cards not shown, decisions.jsonl unreadable: ${(e as Error).message}\n`)
    cardsUnreadable = true
    return new Map()
  }
}
