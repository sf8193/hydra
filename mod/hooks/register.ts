// Hydra's Claude Code mod. The daemon copies mod/ to <state dir>/mods/hydra at boot and
// every session it spawns loads it via CLAUDE_CODE_PLUGIN_DIRS (infra/mods.ts).
// Needs Claude Code >= 2.1.287.
import type { EngineInterface, On } from 'claude-code'
import { channelChats } from './reply.ts'
import { addedWorktrees, githubMcpPost, githubPost, linearTicket, postedLinks, submittedPrUrls } from './watch.ts'
import { usageReport } from './usage.ts'
import { checkSkipRules, createLegibilityState, evaluateLegibility, extractGatedText, hasActiveDeny, isLegibilityReporterTool, matchGatedTool, takePass, targetKeyOf } from './legibility.ts'
import { STANDARDS_TOOL, mayApply, namesTool } from './standards.ts'

const BRIDGE = 'plugin:discord:discord'
// Chats with a Discord message this session hasn't answered (reply) or acknowledged (react) yet.
const unanswered = new Set<string>()
// The waits set since the last message from a chat.
const waitsSince = new Set<string>()
// Two chats were waiting at once (byte): which one an answer is for is unknown, so the daemon's guard handles them.
let ambiguous = false
// Whether classic.Stop ran during this turn. When it is bypassed (managed settings), turn.complete clears unanswered, so a later
// turn's answer is never relayed to an old chat.
let stopRan = false
// Rate-limit windows moved (or none reported yet) and the daemon has not been told.
let usageUnsent = true
// Per-session state for the experimental legibility gate (cleared on session.end).
const legibility = createLegibilityState()

/**
 * The operator's standards that apply to this tool and that this Claude session has not seen today. The daemon decides and records it
 * (infra/standards.ts), and offers its tool only while hydra.toml has a standard and to a session that may read them. It is asked
 * only about a tool a standard may apply to, and told nothing of the call but the tool's name.
 */
async function unseenStandards($: EngineInterface, tool: string): Promise<string | undefined> {
  try {
    const server = (await $.tool.list()).find(t => namesTool(STANDARDS_TOOL, t.name))
    if (!server || !mayApply(server.description, tool)) return undefined
    const r = await $.mcp.call(BRIDGE, STANDARDS_TOOL, { claude_session_id: await $.session.id(), tool_name: tool })
    const said = r.content.map(c => c.type === 'text' ? c.text : '').join('')
    if (!r.isError) return said || undefined
    $.ui.log(`standards not shown: ${said}`)
  } catch (err) {
    $.ui.log(`standards not shown: ${err instanceof Error ? err.message : String(err)}`)
  }
  return undefined
}

// A session that set a wait (hydra's `wait_for`) since the message will be woken to finish: "I'll check back at 5" is not its answer. A wait from before
// the message says nothing of it. The tool's answer to a set names the wait, and called with nothing it lists those still to come (shared/waits.ts). A daemon
// that cannot say is not holding one. The daemon's guard tells the chat when this lasts (app/reply-guard.ts BACKGROUND_HOLD_MS).
const waitSet = (text: string): string | undefined => /^Wait (w-[0-9a-f]+) set:/.exec(text)?.[1]
async function waiting(since: ReadonlySet<string>, $: { mcp: { call(server: string, tool: string, args: object): Promise<{ isError?: boolean; content?: unknown }> } }): Promise<boolean> {
  if (!since.size) return false
  const r = await $.mcp.call(BRIDGE, 'wait_for', {}).catch(() => undefined)
  const text = Array.isArray(r?.content) ? (r.content[0] as { text?: string } | undefined)?.text : undefined
  return !!text && !r?.isError && [...since].some(id => text.includes(id))
}

export function register(on: On) {
  // A PR this session opened or pushed gets watched, so review comments reach its thread.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const r = await next(e)
    // Settled together, so one refused watch doesn't skip the rest. Output redirected to a file or run in the background shows no URLs.
    await Promise.allSettled(submittedPrUrls(e.command, r.text ?? '').map(pr_url => $.mcp.call(BRIDGE, 'watch_pr', { pr_url })))
    return r
  })

  // A worktree this session made with `git worktree add` is recorded against it, so a kill removes it (when nothing is lost).
  // Only a folder that did not exist before the command and does after is the session's own: the command's text and exit
  // status cannot say whether `git worktree add` made it. The directory is read first, since the command may `cd`.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const named = /\bworktree\s+add\b/.test(e.command) ? addedWorktrees(e.command, await $.session.cwd(), await $.env.get('HOME') ?? '') : []
    // $.fs.exists rejects when the call is refused (its documented contract): a folder that cannot be read is not claimed.
    const before = await Promise.all(named.map(p => $.fs.exists(p).catch(() => true)))
    const r = await next(e)
    const after = await Promise.all(named.map(p => $.fs.exists(p).catch(() => false)))
    const made = named.filter((_, i) => !before[i] && after[i])
    const sent = await Promise.allSettled(made.map(path => $.mcp.call(BRIDGE, 'adopt_worktree', { path })))
    // A refused adoption leaves the folder for the session to remove by hand; say so where the session's log shows it.
    sent.forEach((s, i) => {
      const why = s.status === 'rejected' ? String(s.reason) : s.value.isError ? JSON.stringify(s.value.content) : undefined
      if (why) $.ui.log(`adopt_worktree ${made[i]}: ${why}`)
    })
    return r
  })

  // An observer of each measurement: it goes on first.
  // - Context fill goes in the status line as `ctx: N%`, the shape infra/util.ts's footer reader takes first: Claude
  //   Code's own used percentage. Every session hydra launches loads this mod, so none needs a statusline script. The
  //   daemon computes the same figure from the transcript, so the two agree while the session runs on its launch model.
  //   A context with no fill (a new conversation) clears the line, so the daemon's fallback never reads a stale one.
  // - Account-wide rate limits go to the daemon for its usage alerts. Byte alone reports: the limits are the
  //   account's, so one reporter is enough. A failed report is retried next time.
  on('session.measure', async ($, e, next) => {
    const r = await next(e)
    if (e.changed.includes('context')) $.ui.status(e.context.percent === undefined ? undefined : `ctx: ${e.context.percent}%`)
    if (e.changed.includes('rateLimits')) usageUnsent = true
    if (!usageUnsent || e.rateLimits.length === 0) return r
    try {
      if (await $.env.get('HYDRA_ROLE') !== 'main') return r
      const sent = await $.mcp.call(BRIDGE, 'report_usage', usageReport(e.rateLimits))
      if (!sent.isError) usageUnsent = false
    } catch {}
    return r
  })

  // A session that ends (exit, /clear, resume) takes its context line, legibility cache and turn state with it: the next conversation starts empty.
  on('session.end', ($, e, next) => {
    $.ui.status(undefined)
    legibility.reset()
    unanswered.clear()
    waitsSince.clear()
    ambiguous = false
    stopRan = false
    return next(e)
  })

  // Reply guard: a turn that answered a Discord message in the transcript only gets its answer sent to the chat.
  on('prompt.submit', async ($, e, next) => {
    const chats = channelChats(e.text)
    if (chats.length) waitsSince.clear()
    for (const chat of chats) unanswered.add(chat)
    if (unanswered.size > 1) ambiguous = true
    return next(e)
  })
  // Every tool call's observers and pre-call gates (an event takes one hook without a matcher):
  // - the experimental legibility gate: while `[experiments] legibility_gate` is on, checks outgoing chat messages
  //   before sending, logs to <state dir>/legibility-gate.jsonl through the daemon, and fails open on any error.
  // - the standards: a session's first call of the day to a tool one applies to is stopped once to show the operator's file, in the same
  //   stop as the legibility gate's when both would stop it. A subagent's call is let through: its stop would use up the session's showing.
  // - the reply guard: a reply or react answers its chat.
  // - a call that posts on GitHub is reported as it starts and as it ends, with what its output says it posted, so the
  //   daemon's watch that delivers to this session skips it (connectors/github/own-posts.ts). A failed report only
  //   means the post may come back, as before.
  on('tool.call', async ($, e, next) => {
    if (namesTool(STANDARDS_TOOL, e.tool)) return { deny: 'hydra shows the standards itself, before the tools they apply to.' }
    const gated = matchGatedTool(e.tool)
    const now = Date.now()
    const args = e as Record<string, unknown>
    const targetKey = gated ? targetKeyOf(gated, args) : ''
    // The resend of a call the gate stopped is that call: it is not stopped again for a standard.
    const gateResend = !!gated && hasActiveDeny(legibility, targetKey, now)
    const standards = e.agentId || gateResend ? undefined : await unseenStandards($, e.tool)
    let gateStop: string | undefined
    let softNote: string | undefined
    // The resend of a call a standard stopped is not stopped again by the gate. The daemon remembers the showing, so no other tool needs a pass.
    const passes = !!gated && !e.agentId && !standards && takePass(legibility, targetKey, extractGatedText(gated, args))
    if (gated && (gateResend || !passes)) {
      try {
        const target = checkSkipRules(gated, args, { hasPendingDeny: gateResend })
        // The daemon advertises `report_legibility_gate` only while `[experiments] legibility_gate = true` in hydra.toml.
        if (!target.skip && (await $.tool.list()).some(t => isLegibilityReporterTool(t.name))) {
          const decision = evaluateLegibility(legibility, gated, target.audience, target.targetKey, target.text, now)
          // A call the gate passes but a standard stops is not reported as passed: it was not made.
          const reported = decision.action === 'deny' || !standards ? await $.mcp.call(BRIDGE, 'report_legibility_gate', decision.logEntry) : undefined
          // Only enforce and update per-session state when the daemon accepted the report (gate is on in hydra.toml).
          if (reported && !reported.isError) {
            decision.commit()
            if (decision.action === 'deny') gateStop = decision.denyReason
            else softNote = decision.softNote
          }
        }
      } catch (err) {
        // Fail open: a message must never be lost to a hook error.
        $.ui.log(`legibility-gate error (allowed): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (standards && gated) legibility.passes.add(targetKey)
    if (standards || gateStop) return { deny: [standards, gateStop].filter(Boolean).join('\n\n') }
    // Only the mod reports a ticket ($.mcp.call, which no tool.call hook sees): the model's own words are not Linear's.
    if (e.tool.endsWith('__report_linear_ticket')) return { deny: 'hydra reports tickets itself, from what your Linear tool returns.' }
    const post = e.tool === 'Bash' ? githubPost(e.command) : githubMcpPost(e.tool, e)
    const since = new Date().toISOString()
    if (post) await $.mcp.call(BRIDGE, 'report_github_post', { since, urls: post.prs, pr_numbers: post.numbers, unlinked: post.unlinked }).catch(() => undefined)
    const r = await next(e)
    if ((e.tool === 'mcp__plugin_discord_discord__reply' || e.tool === 'mcp__plugin_discord_discord__react') && !r.deny && !r.isError) unanswered.delete(String(e.chat_id))
    if (post) await $.mcp.call(BRIDGE, 'report_github_post', { since, done: true, urls: [...post.prs, ...postedLinks(r.text ?? '')], pr_numbers: post.numbers, unlinked: post.unlinked }).catch(() => undefined)
    const wait = e.tool === 'mcp__plugin_discord_discord__wait_for' && !r.deny && !r.isError ? waitSet(r.text ?? '') : undefined
    if (wait) waitsSince.add(wait)
    const ticket = r.deny || r.isError ? undefined : linearTicket(e.tool, r.text ?? '')
    if (ticket) await $.mcp.call(BRIDGE, 'report_linear_ticket', ticket).catch(() => undefined)
    if (softNote && !r.deny && !r.isError) return { ...r, context: [...(r.context ?? []), softNote] } as typeof r
    return r
  })
  // Stop is the main loop ending a turn (an API error raises StopFailure, a subagent SubagentStop). A session that is
  // still waiting on background work or a scheduled wakeup has not given its answer yet.
  on('classic.Stop', async ($, e, next) => {
    stopRan = true
    if ((e.background_tasks?.length ?? 0) + (e.session_crons?.length ?? 0) > 0) return next(e)
    if (ambiguous) {
      unanswered.clear()
      ambiguous = false
    } else if (e.last_assistant_message && unanswered.size === 1 && !(await waiting(waitsSince, $))) {
      const [chat_id] = unanswered
      const r = await $.mcp.call(BRIDGE, 'reply', { chat_id, text: e.last_assistant_message, progress: null })
      if (!r.isError) unanswered.clear()
    }
    return next(e)
  })
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) stopRan = false
    return next(e)
  })
  // An interrupted turn raises no Stop; its message is left to the daemon's guard, so a later turn's answer isn't sent for it.
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId && (e.isAborted || !stopRan)) {
      unanswered.clear()
      ambiguous = false
    }
    return next(e)
  })
}
