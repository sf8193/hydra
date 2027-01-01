// engines/tmux-paste.ts
//
// Shared serialized bracketed-paste delivery for TUI engines without an inbound channel (agy, Codex).
// One message at a time per session so two pastes before the first Enter cannot merge into one turn.

import type { SessionInfo } from '../sessions/registry.js'
import type { DeliveryResult } from './engine-adapter.js'
import { hosts } from '../infra/host/pool.js'
import { FRESH_START_MS } from '../infra/config.js'
import { nowMs } from '../shared/clock.js'

// A session still in FRESH_START_MS may be booting: wait for its first hook event before pasting.
const READY_WAIT_MS = 60_000

export class PanePaster {
  private readonly sending = new Map<string, Promise<unknown>>()
  constructor(
    private readonly label: string,
    private readonly timing: { pollMs?: number } = {},
  ) {}

  send(info: SessionInfo, text: string, isReady: () => boolean): Promise<DeliveryResult> {
    const run = (this.sending.get(info.sessionId) ?? Promise.resolve()).then(() => this.paste(info, text, isReady))
    const tail = run.catch(() => {}).then(() => { if (this.sending.get(info.sessionId) === tail) this.sending.delete(info.sessionId) })
    this.sending.set(info.sessionId, tail)
    return run
  }

  private async paste(info: SessionInfo, text: string, isReady: () => boolean): Promise<DeliveryResult> {
    const pollMs = this.timing.pollMs ?? 250
    if (nowMs() - info.createdAt < FRESH_START_MS) {
      for (const start = nowMs(); !isReady(); await Bun.sleep(pollMs)) {
        if (nowMs() - start > READY_WAIT_MS) {
          return { status: 'rejected', retryable: true, reason: `${info.tmuxName} has not finished starting: ${this.label} has sent no first event` }
        }
      }
    }
    const host = hosts.of(info), target = { tmuxName: info.tmuxName }
    // Strip ESC so pasted text containing `\x1b[201~` cannot break out of tmux bracketed paste into raw TUI input.
    const safeText = text.replaceAll('\x1b', '')
    try {
      await host.interact(target, { kind: 'paste', text: safeText })
    } catch (err) {
      return { status: 'rejected', retryable: true, reason: `tmux paste into ${info.tmuxName} failed: ${err instanceof Error ? err.message : err}` }
    }
    // The text is in the input now: a failed Enter must not be retried as a whole message, or it would paste twice.
    try {
      await Bun.sleep(150)   // let the pane absorb the bracketed paste before Enter submits it
      await host.interact(target, { kind: 'keys', keys: ['Enter'] })
    } catch (err) {
      return { status: 'rejected', retryable: false, mayHaveLanded: true, reason: `the message was pasted into ${info.tmuxName} but Enter failed: ${err instanceof Error ? err.message : err}` }
    }
    return { status: 'accepted', via: 'tmux-paste' }
  }
}
