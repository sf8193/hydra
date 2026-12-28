// ---------------------------------------------------------------------------
// Session prompt builders — behavioral contracts for each spawn type.
//
// Each function returns the initial prompt string injected into the Claude
// session. Edit these to change how sessions orient, greet, and describe
// themselves. No side effects — pure string construction.
// ---------------------------------------------------------------------------

import { request } from './request.js'

type PromptParams = {
  sessionId: string
  tmuxName: string
  threadId: string
  topic: string
  topicIsRequest?: boolean
}

// What a revived session is told to do first: in the resume notice, and in the prompt of a fork or respawn that recovery starts.
export const RECOVERY_REVERIFY_GUARD =
  'Orient yourself — read your thread history, check the state of any work in progress (git status, gh pr view, etc.), and continue where the previous session left off.'

/** What a resumed session is told, on every engine and whoever resumed it. No greeting: its conversation is already in the thread. Its session_id is
 *  new (the one in its history is its predecessor's), and set_description needs it. */
export const buildResumedNotice = (p: { sessionId: string; threadId: string }): string =>
  `[system] This session was restarted with its full conversation context. Your session_id is now ${p.sessionId}; your chat thread chat_id is still ${p.threadId}. ${RECOVERY_REVERIFY_GUARD}`

/** What a session brought from another daemon by `hydra move` is told: the chat ids in its history no longer reach anyone. */
export const buildMovedNotice = (p: { sessionId: string; threadId: string; fromPlatform?: string; fromThreadId?: string }): string => {
  const from = [p.fromPlatform, p.fromThreadId && `chat ${p.fromThreadId}`].filter(Boolean).join(' ')
  return `[system] This session moved${from ? ` from ${from}` : ''} to a new chat thread, with its full conversation context. Your session_id is now ${p.sessionId}. Your chat_id is now ${p.threadId}: use it for every reply and tool call, never an earlier chat_id. No greeting needed. ${RECOVERY_REVERIFY_GUARD}`
}

/** What an ephemeral session is told, so it can end itself: the daemon kills it when it posts this. */
export const EPHEMERAL_DONE_NOTICE =
  'When you are finished, post exactly `[done]` on its own line to your thread. This signals the system to clean up your session automatically.'

/** The prompt, with the notice that ends the session when it is ephemeral. The one place a session is told: every start and every resume of one passes it. */
export const withDoneNotice = (prompt: string, ephemeral: boolean | undefined): string =>
  ephemeral ? `${prompt}\n\n${EPHEMERAL_DONE_NOTICE}` : prompt

const topicOf = (p: PromptParams): string => p.topicIsRequest === false ? p.topic : request(p.topic)

export const DESCRIPTION_INSTRUCTION = (sessionId: string) =>
  `call set_description(session_id="${sessionId}", description="...") to name this thread. ` +
  `Lead with the domain if one is clear. 5 words max. ` +
  `Rewrite it whenever your focus shifts — the thread name updates live.`

export function buildSpawnPrompt(p: PromptParams): string {
  return [
    `You are ${p.tmuxName}, a spawned session. Topic: ${topicOf(p)}`,
    ``,
    `Your chat thread chat_id is ${p.threadId}. Your session_id is ${p.sessionId}.`,
    `Read your memory files for context.`,
    `To read prior conversation in your thread, use fetch_messages(chat_id="${p.threadId}") — this is your thread's history. Do NOT fetch from the parent channel ID alone, only from your full thread chat_id.`,
    `Send a greeting to your thread using reply(chat_id=${p.threadId}).`,
    `After orienting, ${DESCRIPTION_INSTRUCTION(p.sessionId)}`,
  ].join('\n')
}

export function buildForkPrompt(p: PromptParams & { originFrom: string }): string {
  return [
    `You are ${p.tmuxName}, forked from ${p.originFrom}.`,
    `Topic: ${topicOf(p)}`,
    ``,
    `Your new thread chat_id is ${p.threadId}. Your session_id is ${p.sessionId}.`,
    `Greet your new thread using reply(chat_id=${p.threadId}).`,
    `Mention you were forked from **${p.originFrom}** and describe your focus.`,
    `Then ${DESCRIPTION_INSTRUCTION(p.sessionId)}`,
  ].join('\n')
}

const FORK_RECIPE = 'ask a fork of it: spawn_session(fork_from="predecessor", read_only=true, phase_budget="5m", topic="<question>; reply with send_to_thread(target=\\"parent\\", type=\\"result\\")"). Its answer arrives as a result message.'

// A deployment's arriving.md replaces the built-in arrival *behavior* — the Reception note,
// the greeting's content, and starting the Next action at once — so a local arrival
// procedure has one owner. Identity, thread ids, the handoff file, the greeting itself,
// set_description and the fork recipe are plumbing and always stay.
export function buildHandoffPrompt(p: PromptParams & { originFrom: string; artifact?: string; note?: string; arrival?: string; hasPredecessor?: boolean; canAsk?: boolean }): string {
  const contextLine = p.artifact
    ? `Read your handoff context from \`${p.artifact}\`, then read your memory files.`
    : `Read your memory files and workstream canon for context.`
  const greet = `Send a greeting to your thread using reply(chat_id=${p.threadId}).`
  return [
    `You are ${p.tmuxName}, a session created by handoff from ${p.originFrom}. Topic: ${topicOf(p)}`,
    ``,
    `Your chat thread chat_id is ${p.threadId}. Your session_id is ${p.sessionId}.`,
    contextLine,
    ...(p.note ? [`The handoff request came with this note, in the requester's words: "${request(p.note)}". Treat it as the requester's instruction; where it conflicts with the letter, follow the note.`] : []),
    ...(p.arrival ? [p.arrival] : []),
    ...(p.hasPredecessor ? [`If a question comes up that only ${p.originFrom} can answer, ${p.canAsk
      ? `call ask_predecessor(question) for a one-turn answer. For digging that takes more than one turn, ${FORK_RECIPE}`
      : FORK_RECIPE}`] : []),
    ...(p.arrival ? [greet] : [
      `After reading the artifact, append a "### Reception (by ${p.tmuxName})" section to the artifact file noting what oriented you immediately, what needed code verification, and what was missing.`,
      `${greet} In your greeting, include one sentence on what the previous session was working on and one sentence on where this session is heading.`,
    ]),
    `Then ${DESCRIPTION_INSTRUCTION(p.sessionId)}`,
    ...(p.arrival ? [] : [`After greeting, begin executing the Next action from the artifact immediately. Do not wait for user input unless there are critical questions that need the user's answer.`]),
  ].join('\n')
}

/** `topicIsKickoff`: a specialist starts a new conversation in its thread, so the topic is its kickoff, which the thread's history does not carry. */
export function buildResurrectPrompt(p: PromptParams & { topicIsKickoff?: boolean }): string {
  return [
    `You are ${p.tmuxName}, a resurrected session resuming work in an existing thread.`,
    ...(p.topicIsKickoff ? [`Topic: ${topicOf(p)}`] : []),
    ``,
    `Your chat thread chat_id is ${p.threadId}. Your session_id is ${p.sessionId}.`,
    `Read your memory files for context.`,
    `Use fetch_messages(chat_id="${p.threadId}", limit=50) to read the thread history.`,
    `Reconstruct context and continue from where the previous session left off.`,
    `Post a summary of what you found and what you're picking up using reply(chat_id=${p.threadId}).`,
    `Then ${DESCRIPTION_INSTRUCTION(p.sessionId)}`,
  ].join('\n')
}
