// What the Discord gateway does about a gap in its connection: when to fetch what was lost, one fill at a time, and what to report.
// The gateway feeds it the socket's events; it owns the ledger. A leaf: no discord.js, no daemon.

import { SeenLedger, backfillGap } from './discord-backfill.js'
import type { BootBackfill, InboundOutcome, LateReport } from './gateway.js'
import { nowMs } from '../shared/clock.js'

export type GapIO<M extends { id: string; author: { bot: boolean } }> = {
  /** Every conversation hydra listens in. */
  targets: () => string[]
  fetchAfter: (channelId: string, after: string, limit: number) => Promise<M[]>
  /** Hands one message to the inbound path, marked late; null when nothing is bound to take it (the fill is then skipped). */
  replay: ((msg: M) => Promise<InboundOutcome>) | null
  /** An outage report (or a short gap that left messages behind): how long, and what was fetched again. */
  report: (gapMs: number, late: LateReport | undefined) => void
}

export class GapFill<M extends { id: string; author: { bot: boolean } }> implements BootBackfill {
  readonly ledger: SeenLedger
  /** A non-resumed ready has happened in this process: the next one follows a gap, the first does not (unless the ledger was restored). */
  private everReady = false
  private outageGapMs: number | null = null
  private filling: Promise<void> = Promise.resolve()
  private resolveBoot: (late: LateReport | null) => void = () => {}
  private releaseBootFill: () => void = () => {}
  private readonly bootHold = new Promise<void>(resolve => { this.releaseBootFill = resolve })
  /** Settles once, at the first connect: what was fetched again after the daemon's own downtime (null: nothing was). */
  readonly done: Promise<LateReport | null> = new Promise(resolve => { this.resolveBoot = late => { resolve(late); this.resolveBoot = () => {} } })

  constructor(ledgerPath: string | null, heartbeatPath: string | null, private readonly io: () => GapIO<M>) {
    this.ledger = new SeenLedger(ledgerPath, nowMs, heartbeatPath)
  }

  /** The boot's fill waits for this: sessions revived by auto-recovery are there to take their threads' messages. */
  release(): void { this.releaseBootFill() }

  /**
   * A live message: true when it is new, and is then taken in. A message in a conversation hydra does not listen in is no one's to
   * replay, so it is not kept (the gate drops it anyway). `places`: the conversation and its parent, or `dm`.
   */
  claimLive(channelId: string, id: string, places: string[]): boolean {
    const listens = places.includes('dm') || places.some(p => this.io().targets().includes(p))
    return !listens || this.ledger.claimLive(channelId, id)
  }

  /** The health clock found an outage longer than its threshold: reported once the fill is done. */
  noteOutage(gapMs: number): void { this.outageGapMs = gapMs }

  /** The session resumed: Discord replayed the gap itself. */
  resumed(): void {
    this.ledger.settled()
    this.ledger.alive()
  }

  /** A fresh identify: what the conversations received since the connection was last good is fetched, one fill at a time. */
  identified(): void {
    const gapFrom = this.ledger.gapFrom()
    const first = !this.everReady
    const afterGap = !first || this.ledger.restored
    this.everReady = true
    if (afterGap) this.ledger.open()
    this.filling = this.filling.then(() => (first && afterGap ? this.bootHold : undefined)).then(() => this.fill(afterGap ? gapFrom : null)).catch(err => {
      process.stderr.write(`discord gateway: backfill failed: ${err}\n`)
      this.ledger.settled()
      this.resolveBoot(null)
    })
  }

  private async fill(gapFrom: number | null): Promise<void> {
    const io = this.io()
    let late: LateReport | null = null
    if (gapFrom !== null && io.replay) {
      const found = await backfillGap({
        ledger: this.ledger, gapFrom, channels: [...io.targets(), ...this.ledger.channels()], fetchAfter: io.fetchAfter, replay: io.replay,
      })
      late = { replayed: found.replayed, notRun: found.notRun, lost: found.lost, overCap: found.overCap, tooLong: found.tooLong }
      process.stderr.write(`discord gateway: backfill: ${found.replayed} replayed, ${found.notRun} typed commands not run, ${found.lost} lost, ${found.overCap} over the cap, ${found.failed} conversation(s) failed${found.tooLong ? ', gap over the age bound: none replayed' : ''}\n`)
    }
    this.ledger.settled()
    this.ledger.alive()
    this.resolveBoot(late)
    const outage = this.outageGapMs
    this.outageGapMs = null
    // A short gap is not an outage, but messages left behind are always said.
    if (outage !== null) io.report(outage, late ?? undefined)
    else if (late && gapFrom !== null && (late.overCap > 0 || late.tooLong || late.lost > 0)) io.report(nowMs() - gapFrom, late)
  }
}
