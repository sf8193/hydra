#!/usr/bin/env bun
// agy's hook (registered by engines/agy-config.ts): records what agy says about its own session in the file HYDRA_AGY_STATE names, where the daemon reads it
// (engines/agy-session.ts). The conversation id and transcript path arrive on every event; `live` is 'working' from the session start and each model call
// until a stop, which says 'idle', with backgroundWork when agy stopped while a command it started still runs. Runs for any agy: outside a hydra session
// HYDRA_AGY_STATE is not set and it records nothing. A stop is answered before anything is written, or agy would not know whether to stop.
// The hooks are global and agy's commands inherit HYDRA_AGY_STATE, so an `agy -p` that a session runs fires them too: the file belongs to the agy process that wrote it first.
// A subagent runs inside the session's own agy process, with its own conversation, so its events pass that check. agy names the top conversation in
// rootConversationId (agy 1.6.4 sent it on every event of its `-p`, `-i` and `--conversation` runs; its hooks doc does not list it): an event whose
// conversationId differs from it is a subagent's and is dropped, its stop too, since a subagent's fullyIdle says nothing about the session's work. The conversation after a /clear is its own root.
import { readFileSync, renameSync, writeFileSync } from 'fs'

const event = process.argv[2]
const file = process.env.HYDRA_AGY_STATE
process.stdout.write(event === 'Stop' ? '{"decision":"stop"}' : '{}')   // first: nothing below (a bad input, a failed write) may leave agy unanswered
if (file) {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  let owner: number | undefined
  try { owner = JSON.parse(readFileSync(file, 'utf8')).pid } catch {}
  if (owner !== undefined && owner !== process.ppid) process.exit(0)
  if (input.rootConversationId && input.rootConversationId !== input.conversationId) process.exit(0)   // an agy that does not send it: every event is the session's, as before
  const state = { pid: process.ppid, conversationId: input.conversationId, transcriptPath: input.transcriptPath, live: event === 'Stop' ? 'idle' : 'working', backgroundWork: event === 'Stop' && input.fullyIdle === false, ...(event === 'Stop' && input.terminationReason === 'ERROR' && input.error && { error: String(input.error) }), model: input.modelName }
  const temp = `${file}.${process.pid}.tmp`   // two hooks can run at once
  writeFileSync(temp, JSON.stringify(state))
  renameSync(temp, file)
}
