---
name: digest
description: Main session only. Post the operator's daily digest: what each session did in the last 24 hours and which threads wait on the operator. Use when a schedule says to post the digest, or when the operator asks "what happened yesterday" or "what needs me".
user-invocable: true
---

# Daily digest

Start a Haiku subagent (Agent tool, model haiku) to do the work, then post its result to the operator. Hand it the steps below.

## Subagent steps

1. List live sessions (`list_sessions`). Keep this output out of the message.
2. For each thread, fetch its messages from the last 24 hours. Skip threads with no activity.
3. Link each thread to its newest message. Read the session's entry in `<state dir>/sessions.json` (`HYDRA_STATE_DIR`, else `~/.claude/channels/<platform>`) and take its `threadUrl`. On Slack, replace the `p<digits>` part with `p` plus the newest message's timestamp without the dot (the id `fetch_messages` shows after "id:", like `1793161312.504679`); keep the rest of the URL. On Discord use `threadUrl` as is. Never use `list_sessions` URLs or the DM link.
4. Find each session's emoji: read `shared/session-catalog.ts` (from this skill's base directory: `../../../shared/session-catalog.ts`) and use the emoji next to the session's name. A name that is not in it gets 🔹.
5. Write three parts under a one-line heading:
   - **Yesterday:** 3 lines at most, plain words, what moved overall.
   - **Start here:** only threads where the operator must decide or approve something. One bullet each: `- <emoji> [name](newest-message link): the one question`. If none, write `Nothing needs you.`
   - **What we did:** one bullet per active thread: `- <emoji> [name](newest-message link): what got done, max 15 words`. If nothing is left open, end it with `(done, safe to kill)`.
6. Never call a thread blocked unless it waits on the operator.

Post only those three parts. No session list, no tables, and no "nothing to report" message when no thread was active.
