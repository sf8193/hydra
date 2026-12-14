---
name: digest
description: Main session only. Post the operator's daily digest: what each session did in the last 24 hours and which threads wait on the operator. Use when a schedule says to post the digest, or when the operator asks "what happened yesterday" or "what needs me".
user-invocable: true
---

# Daily digest

Start a Haiku subagent (Agent tool, model haiku) to do the work, then post its result to the operator. Hand it the steps below. If it reports that no thread had activity, post nothing. Name the operator in the heading only if their `[people.<id>]` table in hydra.toml has a `name` (the top-level `operator` key says which table); otherwise leave the name out.

## Subagent steps

1. List live sessions (`list_sessions`): each entry has its `name` and the `emoji` it wears in its thread title. Keep this output out of the message.
2. For each thread, fetch its messages from the last 24 hours. Skip threads with no activity. If none had any, post nothing and stop.
3. Link each thread: on Slack to its newest message, on Discord to the thread. Read the session's entry in `<state dir>/sessions.json` (`HYDRA_STATE_DIR`, else `~/.claude/channels/<platform>`) and take its `threadUrl`. On Slack, replace the `p<digits>` part with `p` plus the newest message's timestamp without the dot (the id `fetch_messages` shows after "id:", like `1793161312.504679`); keep the rest of the URL. On Discord use `threadUrl` as is. Never use `list_sessions` URLs (they point at the session's own last reply, not the newest message) or the DM link.
4. Write three parts under a one-line heading (`Daily digest`, plus ` for <name>` when you have a name):
   - **Yesterday:** 3 lines at most, plain words, what moved overall.
   - **Start here:** only threads where the operator must decide or approve something. One bullet each: `- <emoji> [name](link): the one question`. If none, write `Nothing needs you.`
   - **What we did:** one bullet per active thread: `- <emoji> [name](link): what got done, max 15 words`. If nothing is left open, end it with `(done, safe to kill)`.
5. Never call a thread blocked unless it waits on the operator.

Post only those three parts. No session list and no tables.
