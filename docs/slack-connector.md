# Slack connector

The Slack connector (`connectors/slack/`) routes what Slack apps hear to specialists, from `hydra.toml`. It is one connector of [routing](../diagrams/flow-route.mmd), not the Slack gateway (the operator's own chat surface, [slack.md](slack.md)). Routing reads who sent a message, where, and which apps it tags, never the rest of what it says (only a `[guard]` with `include_text` reads the text). Every key is in [`hydra.example.toml`](../hydra.example.toml).

**Where a message goes.** A conversation is an app, a channel and a thread (or a DM's top level). Its first message binds it to a specialist: the first matching `[[rules]]` entry (a place, an app, or both), else `main` for the operator's DM. Later messages follow the binding, tagged or not, until the conversation is idle a week. A config change re-routes only new conversations. A tag nothing else takes goes to the app's `router` ([the app's router](#the-apps-router)). `hydra route --person <person:id> --place <place>` shows every candidate and why the winner won; `hydra conversations bind` moves one.

**Who may reach it.** `reachable_by` lists roles (`role:<name>`), never people. It is checked on arrival and again on delivery. The operator reaches everyone, `main` hears only the operator, `role:people` is the roster and `role:anyone` admits strangers. A refused tag or DM gets a 🚫 reaction, once. Hydra's notices to senders are reactions, never prose.

**Replies.** A specialist answers with `reply`, passing the delivery's `conversation` as `chat_id`. The text goes into that thread, split at 3,900 characters, and only when the conversation is bound to the caller. A specialist can also post to its own `home_place`. `reply_to=<message ts>` answers one message; in a DM it opens a thread under it, bound to the replier.

**Reactions.** With `reactions` set on a Slack place, a person's emoji reaction is delivered to the session that owns the conversation it is in. It counts once per message, emoji and person (a skin tone is part of the emoji). One person may react 30 times in 10 minutes (`maxReactionsPer10Min`); past that a reaction is counted and logged as `reaction-cap`, not delivered. A reaction made while hydra was disconnected is not recovered.

**Edits.** When the operator edits their own Slack message live in a conversation already bound to a session, specialist or `main`, the session receives the updated text as an `[edit ts="..." edited_ts="..." ...]` item inside the untrusted envelope (on by default; set `[slack] deliver_edits = false` in `hydra.toml` to turn it off, which writes nothing, sends nothing and clears any owed edits). Only the operator's own edits to their own messages are delivered (author and editor checked by Slack user id; no other person's, no bot's, and none of a message an app posted under the operator's account). An edit is heard **live only**: catch-up never looks for edits, so an edit made while hydra is disconnected is missed. An edit never opens a conversation, moves a binding, changes which app answers or changes how its original is delivered (with one exception: an original still in the 4-second coalescing window has its text updated in place), and adding a tag in a live edit does not count as a tag (if the original message was not yet delivered, catch-up still reads the edited text, as before). Because an edit never alters an owed or missed original, the same updated text can occasionally arrive twice (once as the original and once as `[edit]`). With several apps in a thread, the app that took the original message takes its edit (else the most recently active bound app, `hydra.toml` order breaking ties). Link unfurls, reply-count updates and attachment-only changes where the text did not change deliver nothing; deletes are ignored. Rapid edits coalesce in the normal 4-second window into one delivery with the last text. Each edit is deduplicated by `(ts, edited.ts)` (bounded to the 300 most recent edited messages per conversation). A failed or interrupted live edit retries outside the catch-up pass (one retry run at a time, with a per-read deadline) by reading only that single message (`ts`), never moving cursors, replaying other messages or holding ordinary catch-up; retries drop immediately if the message is gone or unreadable, and expire after 24 hours.

**One session per conversation.** `sessions = "per-conversation"` gives each conversation its own session (named `<specialist>_<conversation>`, or a schedule's `session_name`; the session's record says whose conversation it is), so what one person says is never in another's memory. At most `max_sessions` (default 20) run at once; the rest wait, so give such a specialist an `idle`.

**What the specialist reads.** Each delivery is other people's words in a nonce-marked envelope, never instructions. `person`, `roles` and `operator` come from `hydra.toml`; trust those. `name` is only a label.

**Never silent.** A message is *owed* from acceptance until a delivery lands, saved before anything is sent, so a restart loses nothing and a replay never delivers twice. Drops (`expired`, `owed-full`, `too-large`, `tag-cap`, `table-full`, `catch-up-gap`) are logged, counted, and alerted in the specialist's thread, or to `main` when nothing can be posted there. `hydra conversations` is the operator view; with `--json`, `data.entries` gives each conversation as fields beside the `data.conversations` lines: `conversation`; `place`; `target`, as `main`, `specialist:<name>` or `thread:<id>` (what `hydra conversations bind` takes), null while its next message binds it; `session`, the live session in a `thread:` target, null when that thread has none; `idle_s`; `owed`, a count; `bound_by`, who holds it by hand (`tool` a session's bind, `home` a post to its `home_place`, `cli` the operator, `router` a router's hand-off), null while routing alone holds it; `read_as_operator`. The entries are snake_case, as `hydra list --json` is; `data.health` keeps its camelCase.

**Guard.** `[guard]` is your own command, run for each message from anyone but the operator. Exit 0 delivers, 10 drops, 75 keeps it owed; printing `{"target": "specialist:x"}` redirects it. Anything else delivers anyway: a broken guard never silences anyone. With `include_text`, the guard reads the typed text and, for an audio clip, Slack's own transcript of it; the words the voice sidecar adds are judged again before they join, and a late verdict other than the same answer as the first (a drop, a deferral, a different redirect) delivers the message without those words, never elsewhere. A clip the sidecar transcribes is therefore judged twice, so a guard that counts messages counts it twice; a guard that is broken or times out on the second look lets the words through and logs it, as any broken guard lets text through. When a redirect is refused and the message goes to the conversation's own specialist instead, a refused redirect is not a followed one, so the sidecar's words are kept only if a second look sends the message home (typed text and Slack's own transcript always go along).

**Voice clips.** An audio file gets a `[voice transcript]` block in the message: Slack's own transcript when it is finished and whole, else the voice sidecar on the saved file (`HYDRA_TRANSCRIBE_URL`), else none and the clip stays an attachment. Hydra never waits on Slack. The block has its own cap, 3,000 bytes (about three minutes of English; bytes, because a delivery is bounded in bytes), and says so where it is cut. A message offered again (owed) is transcribed again, and a sidecar that stalls holds that thread up to `HYDRA_TRANSCRIBE_TIMEOUT_MS` per clip, two messages at a time. `HYDRA_TRANSCRIBE_ENABLED=0` turns both sources off. A place with `files = false`, and a thread read with the operator's token (the file is never fetched), gets no transcript from either source: nothing from the file reaches the session but its name and why it was not downloaded.

**Catch-up.** Slack replays nothing missed while disconnected, and its live stream loses a message now and then, so a pass reads channel history and every owed or watched thread at boot (once the app first connects, however many tries that takes), after each reconnect and every 10 minutes. It cannot recover a tagged reply (in a DM, any reply) missed in an older thread no conversation was open in.

## Apps in hydra.toml

**Quick setup:** run `hydra slack connect` (on the web app: `hydra --daemon web slack connect`). It opens Slack's app configuration token page, creates and installs the `default` app with `router = "main"` from your pasted token, backs up and writes `.env` (`CONNECTOR_SLACK_BOT_TOKEN`, `CONNECTOR_SLACK_APP_TOKEN`, mode `0600`) and `hydra.toml`, asks to restart hydra (refusing while a run is in progress), and waits until a channel tag is heard and answered. Running it again checks both keys; pressing Enter at the configuration token prompt uses the manual flow below.

For manual setup or additional apps:

```toml
[slack.apps.default]
bot_token_env = "CONNECTOR_SLACK_BOT_TOKEN"     # required: the bot token (xoxb-…)
socket_token_env = "CONNECTOR_SLACK_APP_TOKEN"  # the Socket Mode token (xapp-…); needed to connect
operator_token_env = "SLACK_USER_TOKEN"         # optional: also hear the channels and DMs the operator is in; edits and deletes the operator's own messages, never posts
display_name = "Acme helper"                    # the name in the manifest and every alert (at most 35 characters)

[slack.apps.sales]
bot_token_env = "SALES_SLACK_BOT_TOKEN"
socket_token_env = "SALES_SLACK_APP_TOKEN"
```

- An app id is lowercase letters, digits, `-` and `_`, at most 35 characters. Each token needs its own variable; hydra keeps token variables from every session it starts, and refuses `PATH`, `HOME`, `ANTHROPIC_API_KEY` and the like.
- An app connects when `hydra.toml` loads, with no restart, if its token variables are already in the daemon's environment. One with missing tokens is skipped, with the key to fix named in the alert and the log.
- `hydra slack manifest [<app>]` prints the Slack app to create: Messages tab on and writable, every scope and event the connector uses. Each app's bot must be in the channels it hears, and nothing else should hold a Socket Mode connection on it.

## Apps and routing

Each app is its own connection, with its own bot, reconnects and catch-up. A message leaves through the app that heard it. `hydra route --app <app:id>` shows how an app changes the answer.

- **Rules** name a `place`, an `app`, or both; the first match in file order wins. `target` is `main` or `specialist:<name>`.
- **Pinning:** `pinned_to = ["app:sales"]` on a specialist makes it answer only through those apps, and makes those apps deliver only to specialists pinned to them. `main` is exempt.
- **One owning app answers each message** when several apps share a channel: the app the message tags (first tag wins, even over the bound app), else the app the conversation is bound through, else the place's `default_app`, else the app named `default`, else the first app that delivers there. The others do nothing.
- Hydra reads which bots are in a channel with `conversations.info` (a member is believed for 10 minutes, a non-member for 30 seconds). Adding a second app means adding the `member_joined_channel` and `member_left_channel` events to every existing app and reinstalling each ([Adding an app](slack.md#adding-an-app)).
- Another app's bot message is heard when `hydra.toml` declares it as a person (a `[people]` entry whose address is the app's user id), in a thread bound to a session as anywhere else, and is then judged as that person; an undeclared app is not heard. An app is declared by its user id, so a message with only a `bot_id` and no user (a webhook or legacy bot) is never heard. A message from an app that tags the bot and is not heard is logged. Hydra's own apps are never heard.
- A message an app posts under the operator's account (with the operator's user token) is not heard when Slack marks it as an app's, catch-up included, and nor is an edit of one: it is not the operator's own message. Whether Slack marks a file uploaded with that token is not known ([#1542](https://github.com/sf8193/hydra/issues/1542)); an unmarked one is heard as the operator's own message. `fetch_messages` still reads both, and says `(posted by an app)` after the name on one Slack marks. A draft an app wrote and the operator sent is the operator's own message, and is heard. Under anyone else's account, a message an app posts with that person's token is heard as that person's.

## Which app listens

The operator's harness uses the operator's app: a bot plus `operator_token_env`, so a thread in a channel the bot isn't in is still read, as the operator, and routed to the operator's own sessions. Agents for other people use an app of their own, whose bot sits in the channels the agent serves. Give an agent its own app when it must keep working without the operator (an operator token hears only the channels the operator is in), when people tag it by its own name, or when it lives in a private channel the operator isn't in.

Hearing and speaking are separate. The operator token reads and edits or deletes the operator's own messages; it never posts. Replies, reactions and new threads go out through a bot, only where that bot is a member, and the bot never joins a channel by itself. Where it is not a member, the answer goes to the operator's DM with the app, with a link to the thread.

### The app's router

A tag of an app in a channel thread goes to one place, by the first of these that applies:

1. **A binding.** The thread is already bound to a session or a specialist: it goes there.
2. **A rule.** A `[[rules]]` entry matches the place, the app and the sender: it goes to that rule's target.
3. **The app's router.** `router` on the app, below.

```toml
[slack.apps.<the operator's app>]
router = "specialist:slack-router"      # or "main"

[specialists.slack-router]
workdir = "~/agents/slack-router"       # a folder of its own
kickoff_file = "~/agents/slack-router/kickoff.md"   # a copy of docs/router-kickoff.example.md
model = "sonnet"                        # reading descriptions and asking questions: no need for the default opus
reachable_by = ["role:router-approved"] # who may have a thread routed; a role you give people in [people] (default: all of them)
```

`router = "main"` sends the tag to `main`, which hears only the operator. `router = "specialist:<name>"` sends it to that specialist, the **router**, which hears whoever its own `reachable_by` lets in. With no `router` the tag is unrouted and logged. The router never sees a thread bound to a session, nor a message a rule matched, nor a DM. Its first tag binds the thread to it, so later messages go to it, tagged or not, until it binds the thread to another session. The app reacts 👀 on the tag at once. A router cannot be restricted or write-confined: it binds conversations to other sessions and spawns them, so it is an operator-account session; set `reachable_by` to the people you would let route a thread. Setting one up: [the router guide](slack-router.md).

**A session listens to a thread.** Any session except a protocol guest can call `bind_conversation(<conversation>)` (a Slack app must be declared in hydra.toml) to bind a Slack thread to itself and `unbind_conversation` to let it go; the bind is refused if neither the bot nor the operator can read the thread. If a reply's `ts` is passed instead of the thread's parent `ts`, hydra asks Slack (`conversations.replies`) for the parent and binds the parent thread instead (saying it was a reply and naming the bound thread); this applies to `bind_conversation` (with or without `target`) and `hydra conversations bind`. When Slack isn't connected (or timed out), self-binds and new `hydra conversations bind` calls proceed unchecked and note that a reply's `ts` would hear nothing (whereas `bind_conversation` with `target` refuses an unresolved reply `ts`, since it only hands on an already-open conversation; a Slack read error still refuses self-bind). Each message then arrives with `tagged=true|false` and `from=operator|approved|other`, and a plain session may `reply` into it through the app's bot. A restricted or write-confined session only listens.

**Binding to another session.** `bind_conversation` takes `target` (main and the router for their own conversations, or an unrestricted session above a child's thread), a session by name (`list_sessions`) or `thread:<id>`, and `why`, one line; `hydra conversations bind <conversation> thread:<id> --why "<reason>"` does the same. Nothing is posted in the Slack thread, because its audience is outside hydra. The notice `→ <session> <link>: <why>` goes to the bound session's own thread, which then listens and answers in Slack itself when it judges so. A session above another's thread (including an ended child's, excluding restricted, write-confined, guest, and protocol sessions) can also release that child's Slack thread with `unbind_conversation` (dropping and counting any owed messages), take it over with `bind_conversation(..., why)` or move it to another live session it is also above (`target` and `why`, carrying any owed messages over); the session losing the thread is told in its own thread who took it and why, and specialist bindings stay the operator's to move. A tag in a thread bound to a session stays with that session.

**Finding the session** is the router's own behaviour, written in its kickoff ([`router-kickoff.example.md`](router-kickoff.example.md) is one to copy). It looks in tiers and stops at the first that fits:

| Tier | Where it looks | How it takes the thread |
|---|---|---|
| 1 | A **live** session that fits (`list_sessions`) | Asks it, with `send_to_thread(type="question")`, whether the thread is its to handle; on a confident yes, binds it. A no or no answer in about two minutes: the next candidate, never asking a decliner twice |
| 2 | An **ended** session whose thread fits (`list_sessions` with `include_ended`) | Revives it (`hydra deliver --to thread:<id> --revive`), then binds the thread to it |
| 3 | A **declared specialist** that fits (`hydra specialist list`) | Starts it (`hydra deliver --to specialist:<name>`), then binds the thread to it |
| 4 | **Nothing fits** | Spawns a new session for the thread and binds it |
| 5 | **Last resort** | Asks the operator |

**The event stream.** The daemon appends one JSON line per event to `<state dir>/events/YYYY-MM-DD.jsonl`: ids, names and a bind's `why`, never message text. Three kinds: `route` (a message was delivered or stopped, and which step chose), `bind` (a binding set or changed, with its `why`) and `unbind` (a conversation let go, with a reason). It is the router's memory and the tuning surface: a correction is another bind of the same conversation, and `hydra events --kind bind` shows both. Day files older than `[events] keep_days` (default 30, shared with `<state dir>/progress/`) are deleted.

```sh
hydra events --kind bind --since 14d --limit 40       # the newest 40 binds in 14 days
hydra events --by hydra --since 7d                    # what hydra moved or let go by itself, with why
hydra events --conversation slack:C0ABC:1793732224.093059 --json
```

## DMs and group DMs the operator's app hears

With `operator_token_env`, the operator's app also hears the operator's DMs and group DMs (user scopes `im:history`, `mpim:history` and `im:read`; `hydra slack manifest` adds them, and a reinstall applies them). **Hearing is not delivering:** a place no rule, `[places]` entry or open conversation names is dropped first. Place names:

| Where it happened | Place |
|---|---|
| A DM with one app's bot, from anyone | `slack:app-dm:<app>` (`*` for every app's; `default` for a single-app setup) |
| The operator's DM with one person | `slack:person-dm:<person>` (`*` for every person; a `[people]` id with a Slack address) |
| One group DM | `slack:group-dm:<G id>` (`*` for every group DM) |

```toml
[[rules]]
place = "slack:person-dm:alice"   # the operator's DM with alice
target = "specialist:deals"
```

A DM with someone not in `[people]` goes by no name and is dropped. A refused DM with the bot gets 🚫; a DM with a person or a group DM that nothing routes is logged and counted, never reacted to. DMs with people and group DMs are heard live only: catch-up does not rescan them. `[places]` settings resolve the specific place before `*`. Only `ack` and `files` apply to person-DM and group-DM places.

## Conversations and replies, per app

A conversation is an app, a channel and a thread, so one thread heard through two apps is two conversations. Its id, as `hydra conversations`, `reply`, `bind_conversation` and the guard's stdin write it:

| App | Conversation id | Example |
|---|---|---|
| `default` | `slack:<channel id>[:<thread ts>]` | `slack:C0ABC:1793732224.093059` |
| any other | `slack:<app>:<channel id>[:<thread ts>]` | `slack:sales:C0ABC:1793732224.093059` |

A DM, or a top-level message where `messages = "all"`, has no thread ts. Copy the id from the delivery you are answering.

Replies leave through the app that heard the message. A post that answers no message (a specialist's `home_place`, a new thread) uses the specialist's `speaks_as`, an app it is pinned to; with several apps and none named `default`, a specialist with a Slack `home_place` must set it.

A reply may attach files: at most 10, each an absolute path to a plain file of at most 25 MB. They are checked before anything posts, so a refused file posts nothing, then sent after the text into the same place: the conversation's thread, the thread a `home_place` post or `reply_to` opens, or a DM's top level. A reply needs its text: files alone are refused. Uploading needs the bot scope `files:write`: an app installed without it still posts the text, each file's line says why it did not attach, and health lists the scope (`hydra slack manifest <app>`, reinstall) without alerting. A file Slack gave no clear answer for (a timeout, a 5xx) may be there already, and its line says to check before sending it again. When the bot is not in the channel and the answer goes to the operator's DM, the text goes alone. A restricted session sends no files; a write-confined one sends daemon-owned copies of files it may read.

### Posts with an idempotency key

A `reply` with `idempotency_key`, and the operator's `hydra deliver --to slack:[<app>:]<channel>:<thread root ts> --idempotency-key <key>`, send one message into a thread, once per key: the key rides in the message's metadata (`hydra_idem`), and before posting, hydra reads the thread once, as the bot, for this app's message carrying it. A retry with the same key finds that message and posts nothing. Nothing is stored in hydra (a held post, below, is). The rules:

- **A thread's root.** The ts given must be the thread's first message: a reply's ts is refused, naming the root. A top-level post (a `home_place` post, a DM without `reply_to`, `--to` a channel) is refused, as finding it again would mean scanning a channel.
- **Files.** At most 10. Pictures (png, jpg, jpeg, gif) are uploaded shared nowhere and shown in image blocks in the message. Any other file (a csv, an xlsx) is uploaded into the thread first, one at a time, since Slack has no block that shows it in a message (`connectors/slack/post-once.ts`).
- **One message.** The text goes in markdown blocks, split past 3,000 characters, at most 12,000 in all (Slack's cap), and at most 50 blocks with the pictures. Its start is the notification's fallback text.
- **The read is bounded.** It reads at most 5 pages of the thread (up to 1,000 messages a page, Slack's most; fewer where Slack limits an app), each within 20 seconds; a longer thread, a slow or failed read, or a bot not in the channel (invite it) refuses with nothing posted. A keyed post costs one `conversations.replies` read, which Slack rate-limits (as low as one call a minute for some apps).
- **Outcomes.** Posted or found: the link comes back (`hydra deliver`: exit 0 posted, exit 2 already delivered). Refused: nothing was posted, unless other files were already uploaded into the thread (the result names them, and a retry uploads them again). Not confirmed (sent, no clear answer): Slack may have posted it, and a retry with the same key finds it once Slack has it (wait a minute to be sure). The daemon holds the next call with that key for 30 seconds, so a quick retry does not read before a late post lands; a call from another process, or after a restart, is not held. A refusal after the pictures uploaded leaves them uploaded but shared nowhere, and a retry uploads them again: harmless.

A post made before keyed posts were one message carries the same metadata on its first message, so it is found and reused as it is.

### Held posts (`hydra deliver --at`)

`hydra deliver --to slack:[<app>:]<channel>:<thread root ts> --message <text> --idempotency-key <key> --at <ISO time with zone> [--not-after <ISO time>]` holds one post for its time. Slack holds it (`chat.scheduleMessage`), so it is posted on time while this Mac sleeps or the daemon is down, as the app, into the thread, where a reply reaches whoever the conversation is bound to as usual. `hydra deliver --cancel <key>` takes it back; `hydra deliver --held [--json]` lists them. The diagrams are `diagrams/flow-slack-held-post.mmd` (the flow) and `diagrams/slack-held-post-states.mmd` (its states).

- **Its own command.** The CLI sends `--at`, `--cancel` and `--held` as the daemon's `held` command, not as `deliver`. A daemon that predates it answers `unknown command: held` (exit 1) and posts nothing, so a CLI newer than its daemon (after a reset, before the restart) never posts a held post at once. A CLI that predates `--at` does not know the flag and posts at once: a caller that may meet one checks first that `hydra deliver --held --json` succeeds (an older CLI answers exit 1, `--message or --message-file is required`).
- **The key is taken when it is held.** hydra records it in `<state dir>/slack-held.json` before Slack is asked, so a second call with it returns the held post (exit 2) and asks nothing of Slack, unless the first got no clear answer (below). Every call with a key runs in that key's turn, so two at once are one hold. A refusal frees it. A cancel does not: the cancelled post stays listed, and a re-dated reminder is a cancel and a new key, so the old time never posts. A held post is marked `cancelling` before Slack is asked to delete it, so hydra never posts it late, whatever Slack answers. Slack will not delete a message within a minute of its time: then the cancel says so, and the check after its time records Slack's post if it made one, else marks it cancelled. After an unclear schedule, a retry with the key waits until Slack has had time to list it (the call's 35 s, and 30 s more) before asking again.
- **The key rides in a block.** Slack posts a scheduled message without its metadata. Slack's docs for `chat.scheduleMessage` (read 5 Dec 2026): "Messages scheduled with `chat.scheduleMessage` will not post if the `metadata` parameter is used". So the scheduled message has none, and is one section block, `{ type: "section", block_id: "hydra-held-<sha256 of the key, 40 hex>", text: { type: "mrkdwn", text } }`, with the same text as its `text` (the docs: "If you're using `blocks`, this is used as a fallback string to display in notifications"). The section block's docs: `block_id` is "A unique identifier for a block … Maximum length for this field is 255 characters", and its text at most 3,000 characters. A markdown block would not do: its docs say "The `block_id` is ignored in markdown blocks and will not be retained". Slack's copy is this app's bot's message in the thread carrying that `block_id`, posted no earlier than 2 minutes before its time, and not a message another held post already holds; no text is compared, so whatever Slack does to the text (escapes, links, emoji codes), the block finds it. hydra's late post carries the same block, and is found as Slack's copy is, by its block within its time, never by a key: so neither a plain keyed post with the same key, nor a late post of the same key made before it was settled and dropped, is taken for it. Slack's scheduled list names no thread, block or text, so before Slack has given its id, a held post is found there by its channel and time only, among those made since it was asked and not another's id; where two fit, or one fits while another held post in the channel waits with no id for the same second, they are not told apart, and hydra says so (exit 75) rather than guess; a cancel then marks it `cancelling` first, so hydra never posts it. At their time, the one Slack posted is found in its thread by its block, and the other is decided on the next pass.
- **Copies hydra cannot guard against.** Slack's copy deleted by a person, or edited so it loses its block, before the check: the check cannot tell it from a post Slack dropped, and hydra posts it again (the boundary: a deleted copy is gone from the thread and the list alike). Slack posts its copy after hydra's late post (Slack no longer listing it at the check, then posting after hydra's own read of the thread): two copies.
- **Reads that hold.** The check reads Slack's list first and the thread second, so a copy Slack posts between the two reads (it leaves the list, then is in the thread) is still found; hydra's late post reads the thread once more and takes Slack's copy, by its block, as already posted. Times are compared on one clock where they can be: a copy's ts with the `post_at` hydra sent; the one comparison of Slack's clock with this Mac's (a listed message made since hydra asked) allows 15 minutes either way.
- **One key, one conversation.** A key is held for the conversation and app it was first held for; a call with it for another is refused (Slack's list and schedule answer for one app, so a retry through another could neither find nor replace the first).
- **The check after its time.** Each catch-up pass of the app (at boot, every 10 minutes, after a reconnect or a wake from sleep) checks the held posts at least 10 minutes past their time, with one bounded read of the thread (as a keyed post's) and, if it is not there, Slack's scheduled list. Found: `posted`, with its ts. Still listed (Slack is late): wait for the next pass. A `cancelling` one is `cancelled`. Past `--not-after`: `expired`, never posted, and an alert to whoever held it. Else hydra posts it once now (the key in its metadata, so a retry finds it), `posted`, late by N minutes. A late post Slack refuses is `failed`, with an alert. A read that fails leaves it for the next pass, until its checks have failed to read for a day: then it is `failed`, with an alert that it could not be checked, and hydra posts nothing (a `cancelling` one is `cancelled`). A store file that cannot be read stops the check, with one alert to the main thread. A held post with no pass of its own is settled by any app's pass, `failed`, with an alert (a `cancelling` one, `cancelled`): once past its time when its app is no longer in hydra.toml (it cannot be cancelled before then), and a day past its time when its app has not connected since and this daemon has run a day without it joining (so after a restart, however long the daemon was down, every app has a day to join first).
- **Who.** The operator (a schedule's job included), and a session into a conversation it answers, by `reply`'s rule. A session holds as its specialist when it is one's (`specialist:<name>`), else as its thread (`session:<thread id>`), which outlives its name; the kind is part of the holder, so a session called `operator` is not the operator. `--cancel` and `--held` reach a caller's own held posts; the operator's reach every one. A key another caller holds is refused.
- **Limits.** `--at` with its zone, a date and time that exist (`02-30` and `24:00` are refused), in the future and at most 60 days ahead (Slack allows 120); `--not-after` at or after it; at most 50 waiting per caller. Text only, posted exactly as given, as mrkdwn (as a message's `text` is), at most 3,000 characters (one section block's); `--file`, `--bind`, `--idempotency-ttl`, `--queue`, `--revive` and the session flags are refused. `--at=<time>` reads as `--at <time>`, as does every `--flag=value` where a flag stands (a value such as `--message "--x=y"` is taken whole). `--at` to a session or specialist is refused (#1072).
- **What `--held --json` shows.** Each held post as `{ key, state, held_by, channel, thread_ts, post_at, ts?, late_by?, reason? }`: `held_by` is `slack` (Slack holds it until its time); `post_at` in ISO; `ts` once posted; `late_by` in minutes when hydra posted it late; `reason` when it expired, failed or was cancelled unread. `state` is one of `scheduled`, `posted`, `cancelled`, `expired`, `failed`; hydra's own in-between states (`scheduling`: Slack was asked with no clear answer yet; `cancelling`: a cancel Slack did not clearly carry out) show as `scheduled`. Every settled one is listed 7 days, its key taken meanwhile. Holding a key again answers exit 2 while it waits or once posted, and exit 1 when it was cancelled, expired or failed: it will not post.

### Slack lines in a session's thread

A session bound to a Slack conversation shows its Slack traffic in its own chat thread as one quiet line, never posted into Slack: `📨 from <emoji> [sam](<permalink>) → <summary>` when someone in `[people]` tags the app, and `📤 to <emoji> [thread](<permalink>) → <summary>` when the session replies. `[slack] line_emoji` sets the emoji (default 💬).

### Editing and deleting Slack messages

`edit_message` and `delete_message` take a conversation id as `chat_id` and the message's ts as `message_id`. A bot's message is rewritten with that app's bot token; the operator's own message with the operator token (it needs the user scope `chat:write`). A restricted specialist may touch only its own app's bot messages, in a conversation bound to it. An edit is one message (at most 3,900 characters) with no files. `fetch_messages` reads a conversation through the app its id names, oldest first, `limit` 1 to 100, with `(posted by an app)` after the name on a message Slack marks as another app's, under anyone's account; a restricted session reads only a conversation bound to it.

## Health and alerts, per app

`hydra health` prints one line per app, kept on its own, so one app's trouble neither raises, hides, nor repeats another's:

```
slack connector: 2 apps · 14 conversations · 0 owed
  default: up · last event 1 min ago · catch-up ok 3 min ago · scopes ok
  sales: down 12 min · last event 14 min ago · catch-up failing (…) 40 min ago · missing chat:write (replies)
```

`hydra health --json` has `slack.apps.<id>`: `state` (`off`, `connecting`, `up`, `down`, `exhausted`), the last event and catch-up, `missingScopes`, `tokens`, `connection` (this daemon's own), `connectionCount` (how many Slack counted, when, and whether hydra is `sure` none is its own last socket). `owedLate` lists each conversation whose oldest owed message is older than 20 minutes, with the cause. A missing scope is shown in health and alerted once per episode, naming the app, the scope and the fix (`hydra slack manifest <app>`, reinstall, restart). An alert about one app goes to the specialists that app serves, and to `main` when none does or when it could be posted in none of their threads (a deleted thread, a failed post). The missing-scope and extra-connection alerts count as said only once posted somewhere: until then, an extra connection is tried again at the next count hydra is sure of, and missing scopes the next time hydra itself reconnects (not Slack's routine socket refresh) or restarts.

| You see | Do this |
|---|---|
| `off`, a key named | The token variable is empty: put it in `.env` and restart. |
| `down` or `exhausted` | Check both tokens and the app's Socket Mode setting. Hydra retries (10 s doubling to 5 min) until it connects. |
| `missing <scope>` | `hydra slack manifest <app>`, add it, reinstall, restart. |
| `catch-up failing (…)` | A budget or rate limit resumes on the next pass from where this one stopped; a permanent error says what to do. |
| `live events probably off` | Slack switched the app's events off after too many failed deliveries: turn **Enable Events** back on in its Event Subscriptions, or let hydra do it ([below](#turning-live-events-back-on)). |
| `live events switched back on by hydra, waiting for one to arrive` | Nothing. The next message to the app settles it. |
| `hydra can't turn them back on, its token no longer works` | Run `hydra slack auto-enable-events` with a new token. |
| `Slack counts 2 connections` (or more) | Something else may be connected with the app's socket token and taking some of its events. The count is from when this daemon last connected, and after a network drop, a sleep or a restart it can include the socket this daemon had just lost: the line then says so. Hydra alerts once it is sure: when Slack itself closed the last socket (it does so every few hours) and still counts more than one. Then find the other hydra daemon or bot, on this machine or another, and stop it. |
| `up` and `catchUp.accepted > 0` pass after pass | Live events are being missed, and catch-up delivers them late. Read the connection count on the same line: more than 1 points to an extra connection (above); at 1, restart the daemon for a fresh count, and if it is still 1, look for `socket dropped` in the daemon log. |
| `owed … oldest N min` | The line names the cause; with none, wait for the next pass. |

## Turning live events back on

Slack can switch off an app's live events, for instance after a laptop slept through too many deliveries. Messages then reach hydra only through the catch-up pass, up to 10 minutes late, until someone turns **Enable Events** back on in the app's settings. Hydra can do that for you:

1. Run `hydra slack auto-enable-events` (for another daemon, `hydra --daemon <name> slack auto-enable-events`). It tells you where to click. If events are off right now, hydra tries at the next catch-up pass.
2. At [api.slack.com/apps](https://api.slack.com/apps), under **Your App Configuration Tokens**, generate a token for your app's workspace.
3. Paste the **Refresh Token** (`xoxe-…`) at the prompt, or pipe it in. No restart is needed.

**What the token can do.** It belongs to you and one workspace, not to one app, so it can change the settings of any app you manage there. Hydra uses it only to read an app's settings and send the same settings back, which is what turns events on. An app in another workspace isn't covered: hydra asks you to switch that one on by hand.

**When hydra acts.** Three catch-up passes found messages that never came live, nothing came live in between, and Slack's last sure count shows no extra connection. Hydra then sends the settings back and stays quiet until it knows the result:

- A live event arrives: "Live events are back on".
- Only catch-up finds a message posted 2 minutes or more after that: "hydra couldn't turn them back on", with why and what to click.

If only the app's own messages come live while three passes find people's messages missed, events are on and something else is losing them: hydra says so and doesn't touch the settings.

**Limits.** One try per shutoff, and two in 24 hours for each app. A try Slack turns away for its rate limit doesn't count, and is sent again at the next pass. After that hydra asks you, because whatever makes Slack switch events off is still there. It never sends settings that list no events or have Socket Mode off.

**What it keeps**, in the state folder, readable only by you: `slack-config-token.json` (the refresh token; Slack gives a new one at each use), `slack-auto-enable-events.json` (when it tried) and `slack-manifests/<app id>.json` (the settings it last exported). `hydra health` says when the token was last renewed, or that it no longer works. Slack doesn't document whether an unused refresh token expires, so an old one may turn out dead at the next shutoff: hydra then says so and asks for a new one.

**To turn this off**, delete `slack-config-token.json`.

## Known limits

- A restricted session already running when last checked is not checked again while it runs (#617); only a new start is.
- Slack edits are not covered by `link_previews` (`chat.update` takes no unfurl argument).
- Where two apps share a channel and who is in it is not yet known, each may answer, so both may answer until the membership read lands.
- A tag of a declared app that is down and not in the channel is answered by no one until it is back.
