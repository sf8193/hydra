import { protocol, protocolSeed, versionedFileName } from './dsl.js'
import { NATIVE_SUBAGENT, APPROVED_IN_ADVANCE, isApprovedInAdvance } from './modifiers.js'
import { request } from '../shared/prompts/request.js'
import { parseDuration } from '../infra/util.js'
import { gateway } from '../infra/config.js'
import { countsByRound, criticVerdicts, findingCounts, formatTrend, openAtApproval, stallBar, stuckReason, stuckTwice, STALL_ROUNDS } from '../shared/review-convergence.js'
import { verdicts } from '../shared/protocol-types.js'

// `review +owner-prompted`: before any reviewer exists, the owner (the
// thread's session, which holds the context) shows the operator it understood
// them and writes the prompt the reviewer will start from. Then the run awaits
// the operator for a short window (operator_checks): a reply asks for a
// revision, `approve` or silence lets it run. `+op!` approves in advance: the
// post goes straight to the critic and no check is held.
const CHECK_WINDOW = '5m'
const checkMinutes = () => Math.round((parseDuration(CHECK_WINDOW) ?? 0) / 60_000)

export const REVIEWER_PROMPT_FILE = 'reviewer-prompt.md'

/**
 * The shape of the owner's post in `owner_prompts`, exported so a test can pin it. hydra adds the operator's choices under it.
 * `approvedInAdvance` (`+op!`): nobody checks it, so it offers no strike and calls the prompt the one being sent, not proposed.
 */
export function ownerPromptTemplate(approvedInAdvance = false): string {
  return [
    `🧭 **What I understand you want reviewed**`,
    approvedInAdvance
      ? `<one or two sentences: the target and what "excellent" means here, specific enough that the operator sees what the reviewer is asked>`
      : `<one or two sentences: the target and what "excellent" means here, specific enough to be rejected>`,
    `> <only the operator's own words that set the bar, verbatim>`,
    `I took "<terse word>" to mean <reading>.`,
    ``,
    approvedInAdvance ? `✳️ **I added** *(mine)*` : `✳️ **I'd add** *(mine, strike any)*`,
    `<scope or questions of your own; never verdicts>`,
    ``,
    approvedInAdvance ? `📎 **The prompt I'm sending the reviewer** *(attached)*` : `📎 **The prompt I propose sending the reviewer** *(attached)*`,
    `tl;dr: <N> questions · reads <X> first · leaves <Y> alone`,
  ].join('\n')
}

/** The shape of the attached reviewer prompt, exported so a test can pin it: real markdown, one bold label per field. */
export function reviewerPromptTemplate(): string {
  return [
    `**Goal, in the operator's words**`,
    `> <their words, verbatim>`,
    ``,
    `**Target**`,
    `<the exact files, PR or paths>`,
    ``,
    `**Read first**`,
    `- <skill, lens or file>: <one line on why>`,
    ``,
    `**Constraints**`,
    `- <the operator's constraints>`,
    ``,
    `**Questions**`,
    `1. <a question the review must answer>`,
    ``,
    `**Leave alone**`,
    `<what the reviewer must not touch>`,
  ].join('\n')
}

/** The owner's instructions for owner_prompts. `direct`: `+subagent`, so the reviewers are the owner's own fresh subagents. */
export function ownerPromptsInstructions(topic: string | undefined, direct = false, starter?: string, approvedInAdvance = false): string {
  const reviewer = direct ? 'your fresh review subagents' : 'the critic'
  return [
    `[system] **Adversarial Review, owner-prompted.** No reviewer has started yet. You are **The Owner**: first show the operator you understood them, and write the prompt ${reviewer} will start from.`,
    ``,
    topic
      ? `${starter ? `The words of ${starter}, who started this review for the operator` : `The operator's words`}: ${request(topic)}`
      : `The operator gave no topic; their ask is in the thread's recent messages.`,
    ``,
    `Call \`advance({ content: "..." })\` once, with the post, then a line \`--- ${REVIEWER_PROMPT_FILE} ---\`, then the prompt file. hydra posts the post with the file attached. The post, in your own voice, in exactly this shape:`,
    ``,
    '```',
    ownerPromptTemplate(approvedInAdvance),
    '```',
    ``,
    `- 🧭: ${approvedInAdvance ? 'the one or two sentences are what the operator reads of your reading; make them specific enough that they see what the reviewer is asked.' : 'the one or two sentences are what the operator checks; make them specific enough to be rejected.'} Weave every layer of what they said: the explicit ask, the aim under it, the small gestures. The quote holds only their own words that set the bar, verbatim, so their words stand apart from your reading. Add an "I took … to mean …" line only where they were terse or vague, right under the quote (no blank line). A reflection that only echoes their words proves nothing.`,
    `- ✳️: your own scope or questions, marked as yours${approvedInAdvance ? '' : ' so they can strike them'}. "Nothing." when you have none.`,
    `- 📎: one tl;dr line about the attached prompt.`,
    ``,
    `The file, \`${REVIEWER_PROMPT_FILE}\`, is the prompt ${reviewer} will start from, built from 🧭 plus whatever of ✳️ stands. Real markdown, so it renders: each field a bold label on its own line, its content below, a blank line between fields, lists as \`-\` or \`1.\`, fields in this order:`,
    ``,
    '```',
    reviewerPromptTemplate(),
    '```',
    ``,
    `No output format or verdict vocabulary in it: the reviewer's own instructions carry those.`,
    ``,
    `**Carry the work, never your opinion of it.** Nowhere write a verdict, a finding you have already reached, or how good you think the work is: the reviewer must judge independently, and a prompt written by the work's owner is exactly where anchoring creeps in. Scope and questions, not conclusions.`,
    ``,
    `It is a chat message the operator ${approvedInAdvance ? 'reads, and nothing waits on' : 'answers with "right" or "change it"'}: no headings beyond the three, no filler, no account of how you worked, nothing they do not need to ${approvedInAdvance ? 'read' : 'decide'}. It fits one message (${gateway.maxMessageLength} characters): hydra refuses a longer post, and the detail belongs in the file.`,
    ``,
    approvedInAdvance
      ? `The operator started this with \`+op!\`: they will read the post, but nothing waits on them. When you post, ${reviewer} starts at once from your file, so write it as the final prompt.`
      : `After you post, hydra adds the operator's choices under it, and they have ${checkMinutes()} min: a reply from them comes back to you to revise, \`approve\` starts at once, and silence starts it when the time is up.`,
  ].join('\n')
}

/** The owner's instructions for a revision. `version`: the one it is about to post (2 for the first revision). */
export function ownerPromptsRevision(reply: string, version: number, from?: string): string {
  return [
    from
      ? `[system] ${from}, who started this review and answers for the operator, replied to your prompt:`
      : `[system] The operator replied to your prompt:`,
    ``,
    reply.split('\n').map(line => `> ${line}`).join('\n'),
    ``,
    `Revise and repost it as version ${version} with \`advance({ content: "..." })\`: the post, then \`--- ${REVIEWER_PROMPT_FILE} ---\`, then the file, in the same shapes. Change only what their reply moved; keep the rest as it was.`,
    from
      ? `- hydra has posted their reply in the thread as theirs, and the operator still checks your repost: do not quote it yourself. The quote in 🧭 keeps only the words of the operator's first ask.`
      : `- hydra quotes their note above your post, under 📝 **Your note**: do not quote it yourself. The quote in 🧭 keeps only the words of their first ask.`,
    `- Mark each ✳️ line that is new in this version *(new)*.`,
    `- Label the file line \`📎 **The prompt I propose sending the reviewer, v${version}** *(attached)*\`; hydra names the file \`${versionedFileName(REVIEWER_PROMPT_FILE, version)}\`.`,
    `- The post, with their note above it, fits one message (${gateway.maxMessageLength} characters); hydra refuses a longer one.`,
    ``,
    `The ${checkMinutes()} min window starts over when you post.`,
  ].join('\n')
}

/**
 * The words that set the review for a role spawned after the prelude: the topic, then each reply, oldest first.
 * `starter`: the session that started the review for the operator, whose words the topic is; the replies are still the operator's.
 */
function operatorWords(topic: string | undefined, replies: string[], starter?: string): string {
  const lines = [
    ...(topic ? [`- At the start${starter ? `, from ${starter}, who started this review for the operator` : ''}: ${request(topic)}`] : []),
    ...replies.map((r, i) => `- ${starter ? 'The operator, reply' : 'Reply'} ${i + 1}: ${request(r)}`),
  ]
  const whose = starter ? 'the words that set this review, the operator\'s marked' : "the operator's words"
  return lines.length ? `**${starter ? 'The words that set this review' : "The operator's own words"}**, oldest first:\n${lines.join('\n')}\nWhere the owner's prompt and ${whose} differ, the operator's latest word wins.\n\n` : ''
}

/**
 * Who stood behind the reviewer's prompt: nobody was asked (`+op!`: approved in advance), the starter when its `approve`
 * ended the check, else the operator, who had the chance to correct it. `ownerPrompted`: the run's param of that name.
 */
const checkedBy = (ownerPrompted: unknown, starter?: string, approvedBy?: string) =>
  isApprovedInAdvance(ownerPrompted) ? 'approved in advance with `+op!`: the operator saw it posted but was not asked to check it'
  : starter && approvedBy ? `approved by ${approvedBy}, who started this review for the operator`
  : 'the operator had the chance to correct it'

/**
 * Whether the run stopped because its last verdict was the critic's second stalled `Stuck:` in a row (critic_stuck).
 * Verdicts only: an extend_phase() request after it (the critic's own, or the closing owner's) changes nothing.
 */
const endedStuck = (decisions: ReadonlyArray<{ phase: string; role: string; value: string; because: string }>) => {
  const critic = criticVerdicts(decisions)
  const last = critic.at(-1)
  return !!last && last === verdicts(decisions).at(-1) && stuckTwice(critic.slice(0, -1), last)
}

/** Why a run that stopped without approval stopped, derived from its verdicts (the closing summary records no decision). */
const STOPPED = {
  cap: 'stopped at the round cap',
  stuck: 'stopped: the critic stalled twice with no structural progress',
}
const stopReason = (decisions: Parameters<typeof endedStuck>[0]): keyof typeof STOPPED => endedStuck(decisions) ? 'stuck' : 'cap'

/** The critic's verdict rules, in every mode: tag each finding, declare the open counts, approve once nothing structural is open. */
const findings = (n: number, kind: string) => `${n} ${kind} finding${n === 1 ? '' : 's'}`

export function verdictRules(rounds: number): string {
  return [
    `Post a verdict with evidence after orienting. Tag each finding:`,
    `- **structural**: it changes what the work does, decides or proves: a wrong result, a broken contract, a test that proves the wrong thing, a design choice. A ⬆ architectural finding is structural.`,
    `- **bounded**: a local fix that leaves what the work does unchanged: wording, a name, a comment, a small cleanup.`,
    `End every critique with a line \`Structural: <n> · Bounded: <m>\` as its very last line: the findings still open, neither fixed nor settled. hydra reads the counts from that line only, and shows the trend.`,
    ``,
    `Approve once no structural finding is open, listing the open bounded ones: the owner applies them with no further round. While structural findings are open, use approve_with_changes when their fixes are specific (the owner applies, you recheck) and request_changes when they need the owner's design or answer. Recheck structural fixes only. hydra refuses approve while a structural finding is open, and any other verdict when none is. From your ${STALL_ROUNDS + 1}th critique on, hydra tells you at your turn the structural count of ${STALL_ROUNDS} critiques ago: unless yours is lower, approve with your open findings listed (structural ones included: they go to the human), or add a line \`Stuck: <why>\`. A second \`Stuck:\` verdict in a row ends the review unresolved. This review has a hard cap of ${rounds} critic turns; at the cap, a non-approval result stays unresolved.`,
  ].join('\n')
}

export default protocol('review', {
  emoji: '⚔️',
  display: 'Adversarial Review',
  restart: 'say `review` in this thread',
  spawnedLabel: 'reviewer',

  owner: 'owner',
  initialPhase: 'critic_turn',
  preludes: { ownerPrompted: 'owner_prompts' },
  cleanupPhase: 'cleanup',
  cancelPhase: 'cancelled',

  // What `subagent_review` costs, whichever way it was reached. Rides on the
  // CompletionEvent so a consumer can tell its caller the review was owner-run.
  fallbackDegradation: 'subagent self-review (no adversarial tension)',

  roles: {
    critic: 'The Critic',
    owner: 'The Owner',
  },

  phases: {
    // The critic may spawn private lens helpers (protocol_spawn). Their reports
    // reach the critic only; the single public post is the critic's verdict advance().
    // critic_stuck: a stalled `Stuck:` verdict straight after another (criticStuckTwice) stops the run, as the cap does.
    critic_turn: { actor: 'critic', half: 'top', capabilities: ['protocol_spawn'], privateChildren: true, on: { critic_approve: 'cleanup', critic_feedback: 'owner_turn', critic_conditional: 'apply_changes', critic_stuck: 'unresolved_cleanup', timeout: 'cancelled', cancel: 'cancelled', fallback: 'subagent_review' } },
    owner_turn:  { actor: 'owner', half: 'bottom', on: { owner_posted: 'critic_turn', final_round: 'unresolved_cleanup', timeout: 'cancelled', cancel: 'cancelled' }, advanceEvent: 'owner_posted', finalAdvanceEvent: 'final_round' },
    apply_changes: { actor: 'owner', half: 'bottom', on: { changes_applied: 'critic_turn', unable: 'critic_turn', final_round: 'unresolved_cleanup', timeout: 'cancelled', cancel: 'cancelled' } },
    cleanup:     { actor: 'owner',  half: 'top',    on: { summary_posted: 'complete', timeout: 'complete' }, advanceEvent: 'summary_posted' },
    // The run stopped without approval: at the round cap, or stuck (stopReason). The owner closes the run as on approval
    // (critic retired, summary, transcript saved and struck), but the run ends
    // `unresolved`. Its own phase, not a flag on `cleanup`, so the table alone says
    // which ending a summary leads to.
    unresolved_cleanup: { actor: 'owner',  half: 'top',    on: { summary_posted: 'unresolved', timeout: 'unresolved' }, advanceEvent: 'summary_posted', closing: true },
    // The owner runs the review itself, via fresh subagents. Reached two ways,
    // both through this phase's `fallback` transition: the critic died and
    // auto-resume is exhausted, or the caller asked for it up front with
    // `review +subagent`. Named for what the owner does here, not for which
    // door it came through.
    // Not the cleanupPhase, so the runner drives entry manually and sends the
    // onFallback instructions below — see enterFallbackPhase in protocol-runner.
    // timeout → cancelled (not complete): unlike cleanup, hitting the window here
    // means the review never produced a result, so it's a failure, not a success.
    subagent_review: { actor: 'owner', half: 'bottom', capabilities: ['protocol_spawn'], privateChildren: true, on: { summary_posted: 'complete', timeout: 'cancelled', cancel: 'cancelled' }, advanceEvent: 'summary_posted' },
    // `+owner-prompted` opens here: the owner posts what it understood and the
    // prompt the reviewer will start from, then the run awaits the operator.
    // A reply sends it back for a revision; `approve` or silence starts the
    // run proper (critic_turn, where the critic is spawned). `+op!` skips the
    // check: the post goes straight to critic_turn.
    owner_prompts: {
      actor: 'owner', half: 'bottom', prelude: true, attachment: REVIEWER_PROMPT_FILE,
      statusAction: run => run.preludeBriefVersion ? 'is revising the prompt with your note' : "is writing the reviewer's prompt",
      on: { prompt_posted: 'operator_checks', prompt_approved: 'critic_turn', timeout: 'cancelled', cancel: 'cancelled' }, advanceEvent: 'prompt_posted',
      // `+op!`: approved in advance, so the post goes straight to the run proper and no check is held.
      advanceEventWhen: { param: 'ownerPrompted', value: APPROVED_IN_ADVANCE, event: 'prompt_approved' },
      onEnter: [async (run, prev, content, ctx) => {
        if (prev !== 'operator_checks') return false
        const from = run.replyFrom
        run.replyFrom = undefined
        ctx.sendToActor(run, ownerPromptsRevision(content, (run.preludeBriefVersion ?? 1) + 1, from))
        await ctx.postStatusLine(run)
        ctx.resetTimeout(run)
        return true
      }],
    },
    operator_checks: { prelude: true, awaitsOperator: true, on: { lapsed: 'critic_turn', approved: 'critic_turn', revision_requested: 'owner_prompts', cancel: 'cancelled' } },
    complete:    { actor: 'owner',  half: 'top',    on: {} },
    unresolved:  { actor: 'owner',  half: 'top',    on: {} },
    cancelled:   { actor: 'owner',  half: 'top',    on: {} },
  },

  windows: {
    critic_turn: '10m',
    owner_turn: '30m',
    apply_changes: '30m',
    // The owner applies the approval's bounded findings here before its summary.
    cleanup: '15m',
    unresolved_cleanup: '5m',
    // Heavier than a single owner turn — spawn N subagents, wait, synthesize —
    // so the default fits the work rather than forcing extend_phase. The
    // unconditional backstop is 3x this (135m).
    subagent_review: '45m',
    owner_prompts: '15m',
    operator_checks: CHECK_WINDOW,
  },

  grace: {
    critic: '30s',
    owner: '2m',
  },

  roleConfig: {
    critic: { cadence: 'per-round', waits: true },
  },

  decisions: {
    critic_verdict: {
      phase: 'critic_turn', actor: 'critic',
      options: ['approve', 'request_changes', 'approve_with_changes'] as const,
      descriptions: {
        approve: 'no structural finding open; state what was checked and list the open bounded ones for the owner to apply',
        request_changes: 'structural findings and evidence; the owner fixes or rebuts before re-review',
        approve_with_changes: 'specific fixes for the structural findings; the owner applies them, then you recheck',
      },
      events: { approve: 'critic_approve', request_changes: 'critic_feedback', approve_with_changes: 'critic_conditional' },
    },
    owner_changes: {
      phase: 'apply_changes', actor: 'owner',
      options: ['applied', 'unable'] as const,
      descriptions: { applied: 'list fixes and checks for critic re-review', unable: 'explain why fixes could not be applied' },
      events: { applied: 'changes_applied', unable: 'unable' },
      finalEvent: 'final_round',
    },
  },

  notifications: {
    onExit: (run, outcome, reason) => outcome === 'cancelled'
      ? run.phase === 'unresolved_cleanup'
        ? stopReason(run.decisions) === 'stuck'
          ? `[system] Adversarial Review cancelled while closing after it ${STOPPED.stuck}: ${reason}. Its changes are unresolved; do not report approval.`
          : `[system] Adversarial Review cancelled while closing at its round cap: ${reason}. It reached the cap with changes unresolved; do not report approval.`
        : `[system] Adversarial Review cancelled: ${reason}`
      : run.phase === 'unresolved'
        ? endedStuck(run.decisions)
          ? `[system] Adversarial Review ${STOPPED.stuck}, after ${run.currentRound} critic round${run.currentRound === 1 ? '' : 's'} (${stuckReason(run.decisions) ?? 'no reason given'}). Return the open findings to the caller; do not report approval.`
        : verdicts(run.decisions).at(-1)?.phase === 'apply_changes' && verdicts(run.decisions).at(-1)?.value === 'applied'
          ? `[system] Adversarial Review finished after ${run.currentRound} critic round${run.currentRound === 1 ? '' : 's'}: the requested fixes were applied but not rechecked because the review reached its cap. Return the findings and fix report to the caller; do not report approval.`
          : `[system] Adversarial Review finished with changes unresolved after ${run.currentRound} critic round${run.currentRound === 1 ? '' : 's'}. Return the findings to the caller; do not report approval.`
        : (openAtApproval(run.decisions)?.structural ?? 0) > 0
          ? `[system] Adversarial Review finished after ${run.currentRound} round${run.currentRound === 1 ? '' : 's'}, approved with ${findings(openAtApproval(run.decisions)!.structural, 'structural')} still open: the count stopped falling. List them for the operator as open; do not report a clean approval.`
          : `[system] Adversarial Review finished after ${run.currentRound} round${run.currentRound === 1 ? '' : 's'}. Check the recorded verdict and review path.`,
    onKickoff: {
      owner: (run) => {
        const topic = run.params.topic as string | undefined
        if (run.phase === 'owner_prompts') return ownerPromptsInstructions(topic, run.params.directSubagent === true, run.starterName, isApprovedInAdvance(run.params.ownerPrompted))
        const lines = [
          `[system] **Adversarial Review** — up to ${run.rounds} critic round${run.rounds > 1 ? 's' : ''}; approval may close early`,
          ``,
          `You are **The Owner**. The Critic was spawned and is reading the thread to orient.`,
        ]
        if (run.preludeBrief !== undefined) lines.push(`The Critic was given your \`${REVIEWER_PROMPT_FILE}\`, after ${run.starterName ? 'the words that set the review' : "the operator's own words"}.`)
        else if (topic) lines.push(`The Critic was given the following prompt: '${topic}'`)
        lines.push(``, `When their critique is ready, you'll be notified with the full post and instructions on how to respond.`)
        lines.push(``, `Weigh each finding before you act on it. Rebut, with a one-line reason, a finding that adds words or complexity without adding value; fix the rest, adding as little new text as you can: new text is what the next round reads. Bounded findings can wait: when the critic approves it lists the open ones, and you apply them then, with no further round.`)
        return lines.join('\n')
      },
      critic: () => null,
    },

    // After the status line's action: the open findings by round (`findings 5s·9b → 2s·9b`), and once approved,
    // what the approval left open.
    statusNote: (run) => {
      const trail = countsByRound(run.decisions)
      const open = run.phase === 'cleanup' || run.phase === 'complete' ? openAtApproval(run.decisions) : undefined
      const parts = [
        ...(open?.structural ? [`approved with ${findings(open.structural, 'structural')} open`] : []),
        ...(open?.bounded ? [`${findings(open.bounded, 'bounded')} to apply`] : []),
        ...(trail.length ? [`findings ${formatTrend(trail)}`] : []),
      ]
      return parts.length ? parts.join(' · ') : undefined
    },

    // On the closing lines: the structural findings an approval left open, or every finding a run that never approved
    // left open. Once the closing window has run out, also the approval's bounded findings, applied by no one.
    leftOpen: (run, timedOut) => {
      const approved = openAtApproval(run.decisions)
      const last = approved ?? findingCounts(criticVerdicts(run.decisions).at(-1)?.because ?? '')
      const parts = [
        ...(approved?.structural ? [`approved with ${findings(approved.structural, 'structural')} open`] : []),
        ...(!approved && last && (last.structural || last.bounded) ? [`not approved: ${last.structural} structural · ${last.bounded} bounded open`] : []),
        ...(approved?.bounded && timedOut ? [`${findings(approved.bounded, 'bounded')} not applied`] : []),
      ]
      return parts.length ? parts.join(' · ') : undefined
    },

    turnNote: (run) => {
      // The critic's turn: the count it must go below, by the same rule advance() checks (stalled).
      if (run.phase === 'critic_turn') {
        const trail = countsByRound(run.decisions)
        const bar = stallBar(trail)
        if (bar === undefined) return undefined
        return `[system] ${STALL_ROUNDS} critiques ago the structural count was ${bar} (${formatTrend(trail, STALL_ROUNDS)}). Unless this critique's is lower, approve with your open findings listed, or add a line \`Stuck: <why>\`: hydra refuses any other verdict without one, and a second \`Stuck:\` in a row ends the review unresolved.`
      }
      // The closing turn: what the approval left open, before the summary the owner posts (not part of it).
      if (run.phase === 'cleanup') {
        const open = openAtApproval(run.decisions)
        const lines = [
          ...(open?.bounded ? [`🧹 The critic approved with ${findings(open.bounded, 'bounded')} open. Apply them now, with no further round, and list each under Dispositions.`] : []),
          ...(open?.structural ? [`🧹 The critic approved with ${findings(open.structural, 'structural')} still open, because the count stopped falling. List them under What's next for the operator; do not report them fixed.`] : []),
        ]
        return lines.length ? lines.join('\n') : undefined
      }
      return undefined
    },

    // The owner runs the review itself with fresh subagents. Lenses are
    // suggestions, not a checklist: what's being reviewed drives the choice, and
    // the subagents orient independently rather than inheriting the owner's
    // context. Only the preamble differs by mode — a death is news the owner has
    // to absorb (which critic, how many rounds survive), while a direct request
    // is something the owner already knows it asked for. The task is identical,
    // so it is written once.
    onFallback: (run, ctx) => {
      const topic = run.params.topic as string | undefined

      // Lens modifiers (`+security`, …) were written for the critic's seed. On
      // this path there is no critic to carry them — it died, or was never
      // spawned — so hand them to the owner instead. Without this,
      // `review +subagent +security` quietly loses the +security.
      const lenses = ((run.params.modifiers ?? []) as Array<{ name: string; instructions?: string }>)
        .filter(m => !!m.instructions)
      const helpersDisabled = run.params.noAutoLenses === true
      const autoLenses = run.params.autoReviewLenses === true && !helpersDisabled
      const helpersAllowed = !helpersDisabled
      const lensBlock = lenses.length > 0
        ? [
            `\n**Required lenses** (${lenses.map(m => `+${m.name}`).join(' ')}) — delegate each one exactly as instructed:`,
            ...lenses.map(m => `\n**+${m.name}:**\n${m.instructions}`),
          ]
        : []

      // The opening line is the thread's record of why this run changed shape,
      // so it has to name the actual event. A critic that timed out did not die:
      // it was alive and idle, and the daemon retired it. Saying "died" there
      // would put a false cause in the one message a human reads later.
      const preamble = ctx.mode === 'direct'
        ? [
            `[system] **Subagent review** — you asked for this directly (\`+subagent\`), so no critic was spawned. There is no adversary to argue with: you run the review and you post the result.`,
          ]
        : [
            ctx.cause === 'death'
              ? `[system] **${ctx.deadLabel} died** after ${ctx.resumeAttempts} resume attempt${ctx.resumeAttempts === 1 ? '' : 's'}. Falling back to subagent review — you run it yourself.`
              : `[system] **${ctx.deadLabel} went silent** — its phase window elapsed with nothing posted, so it was retired. Falling back to subagent review — you run it yourself.`,
            ``,
            ctx.completedRounds > 0
              ? `The critic posted findings for ${ctx.completedRounds} of ${run.rounds} round${run.rounds === 1 ? '' : 's'} — read them before choosing your lenses. Focus your subagents on what the critic *didn't* cover.`
              : ctx.cause === 'death'
                ? `No rounds completed before it died.`
                : `No rounds completed before it stalled.`,
          ]
      return [
        ...preamble,
        ``,
        helpersAllowed
          ? `**Your task:** review the work with fresh Claude Code subagents.`
          : `**Your task:** review the work directly; automatic lens subagents are disabled.`,
        ``,
        helpersAllowed
          ? `1. **Pick the lenses that fit what you're reviewing.** They are suggestions, not a checklist. ${autoLenses ? 'For substantial work, delegate relevant lenses such as correctness, readability, test quality, security, or resource lifecycle' : 'Delegate useful lenses when the material warrants it'}; do not fan out blindly. For a genuinely small change, direct review is fine except for any required lens below.`
          : `1. **Do not spawn lens helpers.** The caller used \`+no-lenses\`; review the material directly.`,
        helpersAllowed
          ? `2. **Run one fresh native subagent per chosen lens** ${NATIVE_SUBAGENT}. Nothing is posted to the thread; only your final \`advance()\` is. Give each the review target (the diff / doc / spec) and the relevant thread excerpt inline — subagents may not have the chat tools — and let it orient on its own; do not fork your own context into them, independence is the point. Run them in parallel; include a \`+<lens>:\` section per required lens in your summary.`
          : `2. **Review directly** — do not spawn native subagents or helper sessions for lenses.`,
        helpersAllowed
          ? `3. **Synthesize** their findings yourself — resolve conflicts, drop the noise, keep what's real.`
          : `3. **Post your own findings** after checking the material directly.`,
        topic ? `\n**Focus:** ${topic} — weight your lens choices toward this.` : '',
        // `+owner-prompted`: the prompt the operator let stand is the brief.
        run.preludeBrief !== undefined
          ? helpersAllowed
            ? `\n**Brief each subagent with your \`${REVIEWER_PROMPT_FILE}\`** (${checkedBy(run.params.ownerPrompted, run.starterName, run.approvedBy)}), adding only the review material. Your own conclusions stay out of it: independence is the point.`
            : `\n**Review against your \`${REVIEWER_PROMPT_FILE}\`** (${checkedBy(run.params.ownerPrompted, run.starterName, run.approvedBy)}): its questions are your checklist.`
          : '',
        ...lensBlock,
        ``,
        `When done, post your closing \`advance({ content: "..." })\` using the review summary format.`,
      ].filter(Boolean).join('\n')
    },
  },

  seed: {
    critic: (ctx) => {
      const helpersDisabled = ctx.noAutoLenses === true
      const autoLenses = ctx.autoReviewLenses === true && !helpersDisabled
      const helpersAllowed = !helpersDisabled
      const helperPolicy = helpersDisabled
        ? `**Private sub-reviewers disabled.** The caller used \`+no-lenses\`; review directly and do not spawn lens helpers.`
        : autoLenses
          ? `**Staged fresh passes.** Each round, run ONE fresh pass for the current stage in a native subagent ${NATIVE_SUBAGENT}, then verify the owner's fixes yourself. Stages go big → small:
1. **Architecture** — boundaries, contracts, is this the right shape (use the \`+architecture:\` block below if present).
2. **Correctness / edge cases** — if the repo under review has \`.claude/commands/review.md\` (or \`.claude/skills/review/SKILL.md\`), paste that file's procedure into the subagent's assignment; otherwise a formal correctness review: build a case matrix of the use cases and input/state permutations the change touches (normal paths, failures, retries, races, boundaries, empty/missing values), then walk the code branch by branch for each case and mark it correct / wrong / uncovered with file:line — report every wrong or uncovered case. Other requested lenses (e.g. \`+security:\`) run here too, each in its own subagent.
3. **Simplify** — simplification and readability. Run any requested simplification lens here.`
          : `**Optional private sub-reviewers.** Delegate useful lenses when the material warrants it. Explicit \`+name:\` lenses are required; otherwise a small change may be reviewed directly.`
      const helperInstructions = !helpersAllowed ? '' : !autoLenses
        ? `\n- Run each required \`+name:\` lens in its own native subagent ${NATIVE_SUBAGENT}, quoting its block verbatim, and include a \`+<lens>:\` section per lens in your critique.`
        : `
- Give every fresh-pass subagent only: what its pass reads (below), a one-line purpose, and your **Settled** list (rebutted / accepted tradeoffs / deferred, each with its one-line reason). NOT the debate or your open findings — independence is the point. Tell it: don't re-raise a settled item without new evidence, tag each finding structural or bounded, and tag one that needs a change of shape **⬆ architectural**.
- What a pass reads: a stage's first pass reads the whole scope (the whole PR diff, or how to get it). After that, a pass at the same stage reads only what changed since its last pass, plus whatever a structural fix touched, never the whole scope again. After a ⬆ architectural fix, go back to stage 1, reading the whole scope.
- Move to the next stage once the current stage's pass has no structural finding (its bounded findings stay on your open list), and run it in the same turn: don't spend a round on it. Post when a pass has structural findings, or when stage 3's is clean. You track the current stage; the \`Stage N:\` line in each critique records it. Run subagents in parallel where a stage has several; wait for their answers; do not poll other sessions' panes.
- Each critique: your verification of the owner's structural fixes, the pass's findings under a \`+<lens>:\` section per lens it ran, a line \`Stage N: clean\` (no structural finding) or \`Stage N: <k> structural\`, followed by what the pass read (\`· the whole scope\` or \`· what changed since round R\`), the updated **Settled** list headed by its counts (\`<r> rebutted · <t> tradeoffs accepted · <d> deferred\`), and the counts line last.
- \`approve\` only after \`Stage 3: clean\`, with no structural finding open (unless the count has stalled, below). Every required lens must have had its section in some round. \`advance()\` enforces all three.`
      const preludeBrief = ctx.preludeBrief as string | undefined
      return protocolSeed(ctx.protocol, 'critic', ctx)
      + '\n\n' + (preludeBrief !== undefined
        ? operatorWords(ctx.topic, (ctx.operatorReplies as string[] | undefined) ?? [], ctx.starterName as string | undefined)
          + `**Your prompt**, written by the owner (who holds this thread's context) before you were spawned; ${checkedBy(ctx.ownerPrompted, ctx.starterName as string | undefined, ctx.approvedBy as string | undefined)}:\n\n${preludeBrief}\n\n`
          + `The prompt frames the work; it is not evidence about it. Verify every claim yourself. Find weaknesses, challenge assumptions, and identify risks — be specific: cite code lines, data, or logical gaps.`
        : ctx.topic
        ? `**Your focus:** ${request(ctx.topic)}\nFind weaknesses, challenge assumptions, and identify risks related to this focus. Be specific — cite code lines, data, or logical gaps.`
        : `**Your mandate:** Find weaknesses, challenge assumptions, identify risks, and argue AGAINST the design.\nBe specific — cite code lines, data, or logical gaps. Concede strong points but push hard on weak ones.`
      ) + `\n\n${helperPolicy}${helperInstructions}`
        + `\n\n${verdictRules(ctx.rounds)}\n\nFormat with clear headers. Be substantive and focused.`
    },
  },

  summaryFormat: (run) => {
    const roundArc = Array.from({ length: run.currentRound }, (_, i) =>
      `**Round ${i + 1}️⃣:** Critic ... · Owner ...`)

    const modifiers = run.params.modifiers as Array<{ name: string }> | undefined
    const modNote = modifiers?.length
      ? ` · ${modifiers.map(m => `+${m.name}`).join(' ')}`
      : ''

    // A run that stopped without approval (cap or stuck): the summary is the record of a review that did not approve.
    // It says so first, and ends with what no critic checked and what is left.
    const unapproved = run.phase === 'unresolved_cleanup'
    const stopped = STOPPED[stopReason(run.decisions)]
    const trail = countsByRound(run.decisions)
    return [
      unapproved
        ? `**⚔️ Review Summary: ${stopped}, not approved** (${run.currentRound} of ${run.rounds} maximum rounds${modNote})`
        : `**⚔️ Review Summary** (${run.currentRound} of ${run.rounds} maximum rounds${modNote})`,
      ``,
      unapproved
        ? `🔬 **Synthesis** — one sentence. Say plainly that the review ${stopReason(run.decisions) === 'stuck' ? "stopped without the critic's approval: the critic stalled twice with no structural progress" : "reached its cap without the critic's approval"}.`
        : `🔬 **Synthesis** — one sentence. The review in one breath.`,
      ...roundArc,
      ...(trail.length ? [``, `**Open findings by round** (s structural, b bounded): ${formatTrend(trail, trail.length)}`] : []),
      ``,
      `---`,
      ``,
      `📋 **Dispositions** — <f> fixed · <r> rebutted · <d> deferred`,
      `- ✅ issue — fixed/will fix`,
      `- ❌ issue — rebutted`,
      `- ⚠️ issue — acknowledged, deferred`,
      ``,
      `---`,
      ``,
      `⚡ **Tensions** — what was actually contested, not just flagged. Name the disagreement and who moved.`,
      ``,
      `🌱 **What Emerged** — what nobody asked for that showed up anyway. "Nothing" if the review was routine.`,
      ``,
      ...(unapproved
        ? [
            `🔁 **Fixed, not rechecked** — each change made after the critic's last verdict, which no critic has checked. "None" if there are none.`,
            ``,
            `🧑 **Left for the operator** — every finding still open, and what the operator must check or decide before relying on this work.`,
          ]
        : [`➡️ **What's next** — what happens now and what needs the human.`]),
    ]
  },
})
