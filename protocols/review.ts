import { protocol, protocolSeed, versionedFileName } from './dsl.js'
import { NATIVE_SUBAGENT } from './modifiers.js'
import { request } from '../shared/prompts/request.js'
import { parseDuration } from '../infra/util.js'
import { gateway } from '../infra/config.js'

// `review +owner-prompted`: before any reviewer exists, the owner (the
// thread's session, which holds the context) shows the operator it understood
// them and writes the prompt the reviewer will start from. Then the run awaits
// the operator for a short window (operator_checks): a reply asks for a
// revision, `approve` or silence lets it run.
const CHECK_WINDOW = '5m'
const checkMinutes = () => Math.round((parseDuration(CHECK_WINDOW) ?? 0) / 60_000)

export const REVIEWER_PROMPT_FILE = 'reviewer-prompt.md'

/** The shape of the owner's post in `owner_prompts`, exported so a test can pin it. hydra adds the operator's choices under it. */
export function ownerPromptTemplate(): string {
  return [
    `🧭 **What I understand you want reviewed**`,
    `<one or two sentences: the target and what "excellent" means here, specific enough to be rejected>`,
    `> <only the operator's own words that set the bar, verbatim>`,
    `I took "<terse word>" to mean <reading>.`,
    ``,
    `✳️ **I'd add** *(mine, strike any)*`,
    `<scope or questions of your own; never verdicts>`,
    ``,
    `📎 **The prompt I propose sending the reviewer** *(attached)*`,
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
export function ownerPromptsInstructions(topic: string | undefined, direct = false): string {
  const reviewer = direct ? 'your fresh review subagents' : 'the critic'
  return [
    `[system] **Adversarial Review, owner-prompted.** No reviewer has started yet. You are **The Owner**: first show the operator you understood them, and write the prompt ${reviewer} will start from.`,
    ``,
    topic
      ? `The operator's words: ${request(topic)}`
      : `The operator gave no topic; their ask is in the thread's recent messages.`,
    ``,
    `Call \`advance({ content: "..." })\` once, with the post, then a line \`--- ${REVIEWER_PROMPT_FILE} ---\`, then the prompt file. hydra posts the post with the file attached. The post, in your own voice, in exactly this shape:`,
    ``,
    '```',
    ownerPromptTemplate(),
    '```',
    ``,
    `- 🧭: the one or two sentences are what the operator checks; make them specific enough to be rejected. Weave every layer of what they said: the explicit ask, the aim under it, the small gestures. The quote holds only their own words that set the bar, verbatim, so their words stand apart from your reading. Add an "I took … to mean …" line only where they were terse or vague, right under the quote (no blank line). A reflection that only echoes their words proves nothing.`,
    `- ✳️: your own scope or questions, marked as yours so they can strike them. "Nothing." when you have none.`,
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
    `It is a chat message the operator answers with "right" or "change it": no headings beyond the three, no filler, no account of how you worked, nothing they do not need to decide. It fits one message (${gateway.maxMessageLength} characters): hydra refuses a longer post, and the detail belongs in the file.`,
    ``,
    `After you post, hydra adds the operator's choices under it, and they have ${checkMinutes()} min: a reply from them comes back to you to revise, \`approve\` starts at once, and silence starts it when the time is up.`,
  ].join('\n')
}

/** The owner's instructions for a revision. `version`: the one it is about to post (2 for the first revision). */
export function ownerPromptsRevision(reply: string, version: number): string {
  return [
    `[system] The operator replied to your prompt:`,
    ``,
    reply.split('\n').map(line => `> ${line}`).join('\n'),
    ``,
    `Revise and repost it as version ${version} with \`advance({ content: "..." })\`: the post, then \`--- ${REVIEWER_PROMPT_FILE} ---\`, then the file, in the same shapes. Change only what their reply moved; keep the rest as it was.`,
    `- hydra quotes their note above your post, under 📝 **Your note**: do not quote it yourself. The quote in 🧭 keeps only the words of their first ask.`,
    `- Mark each ✳️ line that is new in this version *(new)*.`,
    `- Label the file line \`📎 **The prompt I propose sending the reviewer, v${version}** *(attached)*\`; hydra names the file \`${versionedFileName(REVIEWER_PROMPT_FILE, version)}\`.`,
    `- The post, with their note above it, fits one message (${gateway.maxMessageLength} characters); hydra refuses a longer one.`,
    ``,
    `The ${checkMinutes()} min window starts over when you post.`,
  ].join('\n')
}

/** The operator's own words for a role spawned after the prelude: the topic, then each reply, oldest first. */
function operatorWords(topic: string | undefined, replies: string[]): string {
  const lines = [
    ...(topic ? [`- At the start: ${request(topic)}`] : []),
    ...replies.map((r, i) => `- Reply ${i + 1}: ${request(r)}`),
  ]
  return lines.length ? `**The operator's own words**, oldest first:\n${lines.join('\n')}\nWhere the owner's prompt and the operator's words differ, the operator's latest word wins.\n\n` : ''
}

export default protocol('review', {
  emoji: '⚔️',
  display: 'Adversarial Review',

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
    critic_turn: { actor: 'critic', half: 'top', capabilities: ['protocol_spawn'], privateChildren: true, on: { critic_approve: 'cleanup', critic_feedback: 'owner_turn', critic_conditional: 'apply_changes', timeout: 'cancelled', cancel: 'cancelled', fallback: 'subagent_review' } },
    owner_turn:  { actor: 'owner', half: 'bottom', on: { owner_posted: 'critic_turn', final_round: 'cap_cleanup', timeout: 'cancelled', cancel: 'cancelled' }, advanceEvent: 'owner_posted', finalAdvanceEvent: 'final_round' },
    apply_changes: { actor: 'owner', half: 'bottom', on: { changes_applied: 'critic_turn', unable: 'critic_turn', final_round: 'cap_cleanup', timeout: 'cancelled', cancel: 'cancelled' } },
    cleanup:     { actor: 'owner',  half: 'top',    on: { summary_posted: 'complete', timeout: 'complete' }, advanceEvent: 'summary_posted' },
    // The round cap reached without approval. The owner closes the run as on approval
    // (critic retired, summary, transcript saved and struck), but the run ends
    // `unresolved`. Its own phase, not a flag on `cleanup`, so the table alone says
    // which ending a summary leads to.
    cap_cleanup: { actor: 'owner',  half: 'top',    on: { summary_posted: 'unresolved', timeout: 'unresolved' }, advanceEvent: 'summary_posted', closing: true },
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
    // run proper (critic_turn, where the critic is spawned).
    owner_prompts: {
      actor: 'owner', half: 'bottom', prelude: true, attachment: REVIEWER_PROMPT_FILE,
      statusAction: run => run.preludeBriefVersion ? 'is revising the prompt with your note' : "is writing the reviewer's prompt",
      on: { prompt_posted: 'operator_checks', timeout: 'cancelled', cancel: 'cancelled' }, advanceEvent: 'prompt_posted',
      onEnter: [async (run, prev, content, ctx) => {
        if (prev !== 'operator_checks') return false
        ctx.sendToActor(run, ownerPromptsRevision(content, (run.preludeBriefVersion ?? 1) + 1))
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
    cleanup: '5m',
    cap_cleanup: '5m',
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
        approve: 'no remaining changes; state what was checked',
        request_changes: 'blocking issues and evidence; owner fixes before re-review',
        approve_with_changes: 'specific bounded fixes to apply, then you recheck',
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
      ? run.phase === 'cap_cleanup'
        ? `[system] Adversarial Review cancelled while closing at its round cap: ${reason}. It reached the cap with changes unresolved; do not report approval.`
        : `[system] Adversarial Review cancelled: ${reason}`
      : run.phase === 'unresolved'
        ? run.decisions.at(-1)?.phase === 'apply_changes' && run.decisions.at(-1)?.value === 'applied'
          ? `[system] Adversarial Review finished after ${run.currentRound} critic round${run.currentRound === 1 ? '' : 's'}: the requested fixes were applied but not rechecked because the review reached its cap. Return the findings and fix report to the caller; do not report approval.`
          : `[system] Adversarial Review finished with changes unresolved after ${run.currentRound} critic round${run.currentRound === 1 ? '' : 's'}. Return the findings to the caller; do not report approval.`
        : `[system] Adversarial Review finished after ${run.currentRound} round${run.currentRound === 1 ? '' : 's'}. Check the recorded verdict and review path.`,
    onKickoff: {
      owner: (run) => {
        const topic = run.params.topic as string | undefined
        if (run.phase === 'owner_prompts') return ownerPromptsInstructions(topic, run.params.directSubagent === true)
        const lines = [
          `[system] **Adversarial Review** — up to ${run.rounds} critic round${run.rounds > 1 ? 's' : ''}; approval may close early`,
          ``,
          `You are **The Owner**. The Critic was spawned and is reading the thread to orient.`,
        ]
        if (run.preludeBrief !== undefined) lines.push(`The Critic was given your \`${REVIEWER_PROMPT_FILE}\`, after the operator's own words.`)
        else if (topic) lines.push(`The Critic was given the following prompt: '${topic}'`)
        lines.push(``, `When their critique is ready, you'll be notified with the full post and instructions on how to respond.`)
        return lines.join('\n')
      },
      critic: () => null,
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
            ? `\n**Brief each subagent with your \`${REVIEWER_PROMPT_FILE}\`** (the operator had the chance to correct it), adding only the review material. Your own conclusions stay out of it: independence is the point.`
            : `\n**Review against your \`${REVIEWER_PROMPT_FILE}\`** (the operator had the chance to correct it): its questions are your checklist.`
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
- Give every fresh-pass subagent only: the whole PR diff (or how to get it), a one-line purpose, and your **Settled** list (rebutted / accepted tradeoffs / deferred, each with its one-line reason). NOT the debate or your open findings — independence is the point. Tell it: don't re-raise a settled item without new evidence, and tag any finding that needs a change of shape as **⬆ architectural**.
- Move to the next stage only when the current stage's pass is clean — and when it is, run the next stage in the same turn (don't spend a round on a clean stage); post when a stage has findings or stage 3 is clean. You track the current stage; the \`Stage N:\` line in each critique records it. After a ⬆ architectural fix, go back to stage 1. Run subagents in parallel where a stage has several; wait for their answers; do not poll other sessions' panes.
- Each critique: your verification of the owner's fixes, the pass's findings under a \`+<lens>:\` section per lens it ran, a line \`Stage N: clean\` or \`Stage N: <k> findings\`, and the updated **Settled** list.
- \`approve\` only after \`Stage 3: clean\` with no code change since, or — when the last round was debate only — \`No code changed since last clean pass\`. Every required lens must have had its section in some round. \`advance()\` enforces both.`
      const preludeBrief = ctx.preludeBrief as string | undefined
      return protocolSeed(ctx.protocol, 'critic', ctx)
      + '\n\n' + (preludeBrief !== undefined
        ? operatorWords(ctx.topic, (ctx.operatorReplies as string[] | undefined) ?? [])
          + `**Your prompt**, written by the owner (who holds this thread's context) before you were spawned; the operator had the chance to correct it:\n\n${preludeBrief}\n\n`
          + `The prompt frames the work; it is not evidence about it. Verify every claim yourself. Find weaknesses, challenge assumptions, and identify risks — be specific: cite code lines, data, or logical gaps.`
        : ctx.topic
        ? `**Your focus:** ${request(ctx.topic)}\nFind weaknesses, challenge assumptions, and identify risks related to this focus. Be specific — cite code lines, data, or logical gaps.`
        : `**Your mandate:** Find weaknesses, challenge assumptions, identify risks, and argue AGAINST the design.\nBe specific — cite code lines, data, or logical gaps. Concede strong points but push hard on weak ones.`
      ) + `\n\n${helperPolicy}${helperInstructions}`
        + `\n\nPost a verdict with evidence after orienting. Use approve only when no changes remain. Use approve_with_changes for bounded fixes you will recheck after the owner applies them; use request_changes for blocking work. Recheck every fix and issue another verdict. You may close early by approving. This review has a hard cap of ${ctx.rounds} critic turns; at the cap, a non-approval result stays unresolved.\n\nFormat with clear headers. Be substantive and focused.`
    },
  },

  summaryFormat: (run) => {
    const roundArc = Array.from({ length: run.currentRound }, (_, i) =>
      `**Round ${i + 1}️⃣:** Critic ... · Owner ...`)

    const modifiers = run.params.modifiers as Array<{ name: string }> | undefined
    const modNote = modifiers?.length
      ? ` · ${modifiers.map(m => `+${m.name}`).join(' ')}`
      : ''

    // At the cap the summary is the record of a review that did not approve:
    // it says so first, and ends with what no critic checked and what is left.
    const atCap = run.phase === 'cap_cleanup'
    return [
      atCap
        ? `**⚔️ Review Summary: stopped at the round cap, not approved** (${run.currentRound} of ${run.rounds} maximum rounds${modNote})`
        : `**⚔️ Review Summary** (${run.currentRound} of ${run.rounds} maximum rounds${modNote})`,
      ``,
      atCap
        ? `🔬 **Synthesis** — one sentence. Say plainly that the review reached its cap without the critic's approval.`
        : `🔬 **Synthesis** — one sentence. The review in one breath.`,
      ...roundArc,
      ``,
      `---`,
      ``,
      `📋 **Dispositions**`,
      `- ✅ issue — fixed/will fix`,
      `- ⚠️ issue — acknowledged, deferred`,
      `- ❌ issue — rebutted`,
      ``,
      `---`,
      ``,
      `⚡ **Tensions** — what was actually contested, not just flagged. Name the disagreement and who moved.`,
      ``,
      `🌱 **What Emerged** — what nobody asked for that showed up anyway. "Nothing" if the review was routine.`,
      ``,
      ...(atCap
        ? [
            `🔁 **Fixed, not rechecked** — each change made after the critic's last verdict, which no critic has checked. "None" if there are none.`,
            ``,
            `🧑 **Left for the operator** — every finding still open, and what the operator must check or decide before relying on this work.`,
          ]
        : [`➡️ **What's next** — what happens now and what needs the human.`]),
    ]
  },
})
