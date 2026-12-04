// The end of a finished run: save its messages to disk, then, for a run that strikes,
// delete from the thread the messages that are in the saved file, and only those. It
// runs in the background after the run has ended, so a slow or failing platform read
// never holds up the owner's advance() or the completion event.
import { gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { dumpTranscript } from '../../infra/transcript-dump.js'
import type { ProtocolRun } from './state.js'

/** Gap between deletes, to stay clear of the platform's rate limits. */
const DELETE_GAP_MS = 1000

/** Reads may start a little before the run did, so clock skew never hides its first message. */
const START_MARGIN_MS = 60_000

/** Where each unfinished save is: still reading, or deleting with `left` messages to go. */
type Stage = { reading: true } | { reading: false; left: number }
const pending = new Map<ProtocolRun, Stage>()

/** Starts the save in the background; it retries reads until they succeed or the thread is gone. */
export function saveAndStrikeLater(run: ProtocolRun): Promise<void> {
  pending.set(run, { reading: true })
  return saveAndStrike(run)
    .catch(err => { process.stderr.write(`daemon: ${run.protocol.name} transcript save failed: ${err}\n`) })
    .finally(() => { pending.delete(run) })
}

/** For shutdown: tells each thread whose save is still running what stays in it. */
export async function announceUnsavedTranscripts(): Promise<void> {
  await Promise.all([...pending].map(([run, stage]) => {
    const line = stage.reading
      ? `_📼 messages left in place: the daemon stopped before the transcript was saved_`
      : `_📼 the daemon stopped while clearing the review; ${stage.left} left in place_`
    return safeSend(run.threadId, line).catch(() => {})
  }))
}

async function saveAndStrike(run: ProtocolRun): Promise<void> {
  const dump = await dumpTranscript(run.threadId, run.protocol.name, run.messageIds, {
    rounds: `${run.currentRound}/${run.rounds}`,
    outcome: run.phase,
    ...(run.params.topic ? { topic: String(run.params.topic) } : {}),
  }, run.statusHistory, {
    since: new Date(run.startedAt - START_MARGIN_MS),
    onSlow: reason => { void safeSend(run.threadId, `_📼 still saving the transcript: ${reason}, retrying_`) },
  })

  if ('threadGone' in dump) {
    process.stderr.write(`daemon: ${run.protocol.name} transcript for ${run.threadId}: the thread is gone, so nothing was saved or struck\n`)
    return
  }
  if ('failed' in dump) {
    const n = run.messageIds.length
    void safeSend(run.threadId, `_📼 transcript not saved (${dump.failed}), so ${n === 1 ? 'this run\'s message was' : `this run's ${n} messages were`} left in place_`)
    return
  }
  const unreadNote = dump.unread.length > 0 ? ` · ${dump.unread.length} left in place: could not be read` : ''
  // Saved, then struck: all but the lines the run leaves in the thread (stayInThread), which are saved too.
  const strikeIds = dump.kept.filter(id => !run.stayInThread?.includes(id))
  if (!run.strike || strikeIds.length === 0) {
    void safeSend(run.threadId, `_📼 transcript saved: \`${dump.saved}\`${unreadNote}_`)
    return
  }

  let struck = 0
  let failures = 0
  const total = strikeIds.length + dump.unread.length
  pending.set(run, { reading: false, left: total })
  for (let i = 0; i < strikeIds.length; i++) {
    try { await gateway.delete(run.threadId, strikeIds[i]); struck++ } catch { failures++ }
    pending.set(run, { reading: false, left: total - struck })
    if (i < strikeIds.length - 1) await new Promise(r => setTimeout(r, DELETE_GAP_MS))
  }
  const goneNote = dump.alreadyGone.length > 0 ? ` · ${dump.alreadyGone.length} already deleted` : ''
  const failNote = failures > 0 ? ` · ⚠️ ${failures} delete${failures > 1 ? 's' : ''} failed` : ''
  void safeSend(run.threadId, `_📼 transcript saved: \`${dump.saved}\` · ${struck}/${strikeIds.length} messages struck${goneNote}${unreadNote}${failNote}_`)
}
