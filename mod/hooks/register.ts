// Hydra's Claude Code mod. The daemon copies mod/ to <state dir>/mods/hydra at boot and
// every session it spawns loads it via CLAUDE_CODE_PLUGIN_DIRS (infra/mods.ts).
// Needs Claude Code >= 2.1.287.
import type { On } from 'claude-code'
import { channelChats } from './reply.ts'
import { addedWorktrees, githubMcpPost, githubPost, linearTicket, postedLinks, submittedPrUrls } from './watch.ts'
import { usageReport } from './usage.ts'
import { checkSkipRules, createLegibilityState, evaluateLegibility, hasActiveDeny, isLegibilityReporterTool, matchGatedTool, targetKeyOf } from './legibility.ts'

const BRIDGE = 'plugin:discord:discord'
// Chats with a Discord message this session hasn't answered (reply) or acknowledged (react) yet.
const unanswered = new Set<string>()
// Whether this turn already put text in a chat (or left an ambiguous/relayed reply handled at Stop), so latest_status skips it.
// Cleared as a turn starts: a prompt that arrives mid-turn must not reset it.
let posted = false
// Two chats were waiting at once (byte): which one an answer is for is unknown, so the daemon's guard handles them.
let ambiguous = false
// Whether classic.Stop ran during this turn. When Stop is bypassed (e.g. managed settings), turn.complete clears unanswered
// so a single owed turn does not permanently silence latest_status on later turns.
let stopRan = false
// Rate-limit windows moved (or none reported yet) and the daemon has not been told.
let usageUnsent = true
// Per-session state for the experimental legibility gate (cleared on session.end).
const legibility = createLegibilityState()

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
    ambiguous = false
    posted = false
    stopRan = false
    return next(e)
  })

  // Reply guard: a turn that answered a Discord message in the transcript only gets its answer sent to the chat.
  on('prompt.submit', async ($, e, next) => {
    for (const chat of channelChats(e.text)) unanswered.add(chat)
    if (unanswered.size > 1) ambiguous = true
    return next(e)
  })
  // Every tool call's observers and pre-call gates (an event takes one hook without a matcher):
  // - the experimental legibility gate: while `[experiments] legibility_gate` is on, checks outgoing chat messages
  //   before sending, logs to <state dir>/legibility-gate.jsonl through the daemon, and fails open on any error.
  // - the reply guard: a reply or react answers its chat.
  // - a call that posts on GitHub is reported as it starts and as it ends, with what its output says it posted, so the
  //   daemon's watch that delivers to this session skips it (connectors/github/own-posts.ts). A failed report only
  //   means the post may come back, as before.
  on('tool.call', async ($, e, next) => {
    const gated = matchGatedTool(e.tool)
    let softNote: string | undefined
    if (gated) {
      try {
        const now = Date.now()
        const args = e as Record<string, unknown>
        const targetKey = targetKeyOf(gated, args)
        const target = checkSkipRules(gated, args, { hasPendingDeny: hasActiveDeny(legibility, targetKey, now) })
        // The daemon advertises `report_legibility_gate` only while `[experiments] legibility_gate = true` in hydra.toml.
        if (!target.skip && (await $.tool.list()).some(t => isLegibilityReporterTool(t.name))) {
          const decision = evaluateLegibility(legibility, gated, target.audience, target.targetKey, target.text, now)
          const reported = await $.mcp.call(BRIDGE, 'report_legibility_gate', decision.logEntry)
          // Only enforce and update per-session state when the daemon accepted the report (gate is on in hydra.toml).
          if (!reported.isError) {
            decision.commit()
            if (decision.action === 'deny') return { deny: decision.denyReason }
            softNote = decision.softNote
          }
        }
      } catch (err) {
        // Fail open: a message must never be lost to a hook error.
        $.ui.log(`legibility-gate error (allowed): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Only the mod reports a ticket ($.mcp.call, which no tool.call hook sees): the model's own words are not Linear's.
    if (e.tool.endsWith('__report_linear_ticket')) return { deny: 'hydra reports tickets itself, from what your Linear tool returns.' }
    const post = e.tool === 'Bash' ? githubPost(e.command) : githubMcpPost(e.tool, e)
    const since = new Date().toISOString()
    if (post) await $.mcp.call(BRIDGE, 'report_github_post', { since, urls: post.prs, pr_numbers: post.numbers, unlinked: post.unlinked }).catch(() => undefined)
    const r = await next(e)
    if ((e.tool === 'mcp__plugin_discord_discord__reply' || e.tool === 'mcp__plugin_discord_discord__react') && !r.deny && !r.isError) unanswered.delete(String(e.chat_id))
    if (/^mcp__plugin_discord_discord__(reply|decision|act_and_report|advance)$/.test(e.tool) && !r.deny && !r.isError) posted = true
    if (post) await $.mcp.call(BRIDGE, 'report_github_post', { since, done: true, urls: [...post.prs, ...postedLinks(r.text ?? '')], pr_numbers: post.numbers, unlinked: post.unlinked }).catch(() => undefined)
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
      if (unanswered.size > 0) posted = true
      unanswered.clear()
      ambiguous = false
    } else if (e.last_assistant_message && unanswered.size === 1) {
      const [chat_id] = unanswered
      const r = await $.mcp.call(BRIDGE, 'reply', { chat_id, text: e.last_assistant_message, progress: null })
      if (!r.isError) {
        unanswered.clear()
        posted = true
      }
    }
    return next(e)
  })
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      posted = false
      stopRan = false
    }
    return next(e)
  })
  // An interrupted turn raises no Stop; its message is left to the daemon's guard, so a later turn's answer isn't sent for it.
  // `[threads] latest_status` reports on turn.complete rather than classic.Stop: on machines with managed settings,
  // cc-plugin-sec-default bypasses user-tier classic.* hooks, while turn.complete still runs. When classic.Stop does run,
  // it fires before turn.complete and sets `posted` when it relays or defers an owed reply so turn.complete does not also report it.
  // When classic.Stop did not run (bypassed, aborted, error or refusal), turn.complete clears unanswered/ambiguous after the check
  // so an owed turn handled by the daemon guard does not silence later turns.
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) {
      if (!e.isAborted && e.reason === 'answer' && !posted && unanswered.size === 0 && e.answer.trim() && (await $.tool.list().catch(() => [])).some(t => t.name.endsWith('__report_unposted'))) {
        await $.mcp.call(BRIDGE, 'report_unposted', { text: e.answer }).catch(() => undefined)
      }
      if (e.isAborted || !stopRan) {
        unanswered.clear()
        ambiguous = false
      }
    }
    return r
  })
}
