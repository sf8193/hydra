# The Home board language

**A session says what it carries as items; hydra groups them by who holds the next move; a surface draws them in its layout: modules in an order a config may change, never what is hidden.** Slack's Home tab is the older classic board unless `[home.slack]` opts in (last section).

Status: built (on the Discord board; Slack's tab uses it only when `[home.slack]` is set). The stated form (`progress.overview`, #1166), `name`, `builder`, the CI mark on a PR link and the roll-up (#1174), and the default board's derived items (`itemsOf` in `shared/home-board.ts`, the one adapter every row is drawn from) exist. This page is the contract they meet.

The board is read on a phone. Every rule below is chosen for one glance: who it waits on, what the next move is, how long it has waited.

## The picture

```mermaid
flowchart LR
  S["a session's reply<br/>progress"] --> A{{"itemsOf(session)"}}
  A -- "stated: overview.items" --> I["items"]
  A -- "not stated:<br/>needs_you, in_flight, next" --> I
  C["its thread's open<br/>decision cards"] --> A
  I --> O["overview<br/>lead · headline · groups"]
  O --> B["board model<br/>one session, one tree, or all"]
  B --> D["Discord renderer<br/>embeds"]
```

`itemsOf` is the one adapter: whatever a session said, it comes out as items. The board model has one drawing path (Discord). The Discord renderer escapes text for Discord's markup and fits it to Discord's limits; it decides nothing about what is shown.

## The item

One thing a session carries. A line on the board.

| Field | Meaning | Type | Bound | Example |
|---|---|---|---|---|
| `key` | What names it: the case or ticket. Its identity: the same key with the same holder, sent again, is the same item, so two items of one overview that share both are one and only the first is drawn; the reply that sends them says so (`overview has two items with the same key and holder`), and the overview is kept as sent. Give each step or case its own key. Drawn first on the line, as a link to `url` when the item has one, then the `name` in bold; with no `name` it is drawn alone, in bold. An item with no `url` whose key is a ticket key (`[tickets]`, below) links to its ticket. | string | required, 40 chars | `INC-2041` |
| `name` | What the operator reads it as: 2 to 4 words, drawn after the key, in bold. With none, the key is drawn in its place. | string | optional, 28 chars | `Stuck wire` |
| `label` | Where it stands, in a few words, drawn as a code tag after the name; the name says what it is, the label how it is going. | string | optional, 40 chars | `cause fixed · impact restoring` |
| `phase` | Where the case stands, from a closed set: `investigating`, `deciding`, `fixing`, `remediating`, `fixed`, `complete`; or two, one per track, for a case whose cause and impact move apart (`["fixed", "deciding"]`). Drawn as a coloured dot and then the tag (below). Sent in place of a `label` that says the same; on an item that follows its builder, taken from the builder's progress; anything else refuses the whole overview. | a phase, or a list of two | optional | `["fixed", "deciding"]` |
| `move` | The next act, verb first, in plain words. With an `act`, its bold label is the verb and the move is what follows it (`**Send Slack** to Ops: the wire cancel answer`). | string | required, 200 chars | `Call the bank to release it` |
| `act` | What kind of act the move is, and where it is done: a verb/via pair from a closed set (below). Drawn as a bold label before the move (**Send Slack**), its icon and word on the direct link (`🔗 draft`). An item held by `"you"` with none is warned about, as one with no `move_url` is; a pair outside the set refuses the whole overview. | `{ verb, via }` | optional | `{ "verb": "send", "via": "slack" }` |
| `move_url` | Where the move is done (an admin page, a form, a PR to merge). The board draws the `move` text as the link, so the act is the tap; the text stays escaped, only the URL is wrapped. Keep `move` plain words: a markdown link (`[text](url)`) or `<url>` inside it is shown as text, and the reply that sends one says to put the URL here (`overview has a link inside the move of …`; the overview is kept as sent). A `links` entry equal to it is not drawn again. When hydra has the reply that first carried the item (below, "Where an item links"), the act links that reply instead and the `move_url` follows the move as a second link, named for what it opens: `[start the dry run](reply) · [task ↗](move_url)`. Stored as `moveUrl`. | http(s) URL | optional, 500 chars | `https://admin.example.com/tasks/9` |
| `holder` | Who the move waits on: `"you"` (the operator, never a session: a move waiting on the spawning session or another session is `{ external: "<session name>" }`), `"me"` (this session), or `{ external: "<who>" }`. | enum or object | required, except on an item that names a `builder` (left out, it follows that session's turn) or sets `not_started: true` (in place of holder and builder); `external` 40 chars | `{ external: "the bank" }` |
| `not_started` | Queued work with neither a `holder` nor a `builder` yet. Refused if `holder` or `builder` is also set. Drawn in its own `Not started · N cases` group after On others, with `no builder yet`. | boolean | optional (`true` only with neither `holder` nor `builder`) | `true` |
| `wait_until` | When this item will be checked again. Must include a time (date-only values like `2026-12-25` are dropped). Drawn as `⏰ checks again 5:23 PM` (with the weekday when not today, e.g. `Fri 9:45 AM`, and the date at 7+ days out, e.g. `Fri Jan 15 9:45 AM`) in the daemon's timezone until the time passes. On an item that follows its builder, taken from the builder's turn. | ISO 8601 date-time string | optional; invalid or date-only dropped with a note | `2026-12-25T17:45:00Z` |
| `meanwhile` | What is happening meanwhile while waiting. Drawn on its own line (`Meanwhile: <text>`). On an item that follows its builder, taken from the builder's turn. | string | optional, 200 chars, one line | `following the held wire` |
| `since` | When it began waiting. Drawn only past a day, as `⚠ 2d`. Absent: hydra uses when it first saw this key with this holder (`seen`). | ISO 8601 string | optional | `2026-12-15T09:00:00Z` |
| `url` | Where the item lives. Drawn as the link of its `key`; on an item with no `name` and no `move_url`, the move links to it (the key stands in the name's place, so the act is the one tap). | http(s) URL | optional, 500 chars | `https://linear.app/…/INC-2041` |
| `links` | Threads and pages around it, drawn last on the line. A PR's link carries its CI mark (✓ ✗ ⏳) when the session watches that PR. A line draws each URL once: a link equal to the key's `url`, the `move_url` or the chip's thread (a trailing slash apart), or sent twice, is not drawn again. | list of http(s) URLs | optional, 3 | `["https://github.com/o/r/pull/12"]` |
| `builder` | The child session carrying it, drawn as its emoji and name. See roll-up. An item that names one and sends no `holder` follows that session's effective turn (see below). | session name | optional, 40 chars | `worker-a` |

A line reads: ``- INC-2041 **Stuck wire** · `cause fixed` · the bank · Call the bank to release it · ⚠ 2d · 🛠 worker-a · PR #12 ✓``, the key a link to `url`, the act a link when `move_url` is given. Two visible changes: Discord lines are now key-first (they were name-first, with no key before the name), and on Slack the label is set off with ` · ` (it followed the name with a space). That is the default `line`; see Item lines.
The order is fixed: key (a link to `url`, or plain), name (bold; the key alone, in bold, when there is none), label (a code tag), who (the name, when others hold it), move (linked to the reply that carried it, else to `move_url`, else to `url` on an item with no name; with both a reply and a `move_url`, the `move_url` follows as `· [kind ↗]`), wait, builder, links.

Text past its bound is cut, except `name` and `label`: a `name` over 28 characters or a `label` over 40 refuses the whole overview, like a missing key, and the reply is told why (`why`), so neither is cut mid-word. A bad or unplaceable link, `move_url` or time is dropped (the item stays, its move drawn plain) and the reply says so; on Discord, a `@me` link to a thread hydra knows is stored with its server id, a cached real DM link stays, and an unplaceable `@me` link is dropped with a note. An item without a key, a move or a holder (an item that names no builder), or with a holder that is none of the three, refuses the whole overview (`parseOverview`, `app/progress.ts`). A complete item (`phase` `complete` on all tracks) still held by `"me"`, or a step that waits (`wait_until`, or an external holder) with no `meanwhile`, draws a note in the result rather than a refusal. A refusal is never a note: the rest of the progress is stored and the last overview stays, and the caller is told first, as an error where it can be (`set_progress`, and `hydra progress`, which exits 1), as the reply result's first lines where the reply has posted (`overview refused, the last one stays: <why>`, then `stored anyway: in_flight, next, ...`). At most 24 items. A reply that moves the turn (`holder` or `next`) and sends no overview, while the stored overview has no item with that holder and move (case and spacing apart), is told `your turn changed but your overview did not: re-send the overview so the board's steps match`; it is stored as sent.

### Phases

An item's `phase` says where its case stands, and the board draws one dot for it before the tag:

| Phase | Dot |
|---|---|
| `investigating` | 🔴 |
| `deciding` | 🟠 |
| `fixing` | 🟡 |
| `remediating` | 🔵 |
| `fixed`, `complete` | 🟢 |

A case on two tracks sends both phases: the tag reads ``🟠 `fixed · deciding` ``, and the dot is the one of the phase further behind, since the case is as far along as its slower track. A feed compares the same tag, so a phase that moves posts as a label does. A `label` stays as it was: an item that sends no phase draws its label with no dot, and a trouble hydra adds to an item's tag comes before its phase (``🟡 `⚠ Needs you · fixing` ``).

A session's own progress takes `phase` too, from the same set and with the same check (anything outside it refuses the progress). Omitting it in a new progress object clears it; `progress: null` keeps it. It is drawn on the session's row (and on its On you / On others line), carried in `list_sessions` and `hydra list --json`, kept across hydra turn facts (a login or owed reply does not move the case's phase), and followed by any overview item that follows the session as its builder. An older build ignores `phase` on both items and session progress, and draws labels as before.

### Acts

An item's `act` says what kind of thing its holder does, and where: a verb paired with the place it is done. The pair decides the bold label before the move and the icon and word of its direct link (`shared/acts.ts`). There are nine verbs and ten pairs; `send` has two places.

| `verb` / `via` | Label | Icon | Its direct link reads |
|---|---|---|---|
| `send` / `slack` | **Send Slack** | 🔗 | `draft` |
| `send` / `email` | **Send email** | ✉️ | `draft` |
| `run` / `task` | **Run task** | ⚙️ | `task` |
| `merge` / `pr` | **Merge PR** | 🔀 | the PR's number (`#10371`) |
| `review` / `pr` | **Review PR** | 👀 | the PR's number |
| `decide` / `card` | **Decide** | 🗳️ | `card` |
| `approve` / `thread` | **Approve** | ✍️ | `thread` |
| `login` / `page` | **Log in** | 🔑 | `page` |
| `check` / `page` | **Check** | 👁️ | `page` |
| `click` / `website` | **Click on website** | 🖱️ | `site` |

`click` / `website` is hand work on a bank's or vendor's website: an upload, a setting flipped, a button pressed.

An item held by `you` must give the operator somewhere to act, or the overview is refused (`deadAsk` in `shared/overview-reads.ts`; the last overview stays):

- `decide` / `card` needs an open decision card in the session's thread whose `case` is the item's key. A card is on the board by itself, so most items like this are not needed.
- `approve` / `thread` needs one of: a `move_url`, a `url` (Slack, and Discord for a named item, link the key to it, not the move), the reply that first carried the item (where the platform links messages; Web does not), or such a card. `links` do not count: On you does not draw them.

Any other act with no link still draws only a warning.

Drawn, in a hand-off feed and on the board alike:

```
-# ⠀⠀⠀⠀◦ ❶ **Send Slack** to Ops: the wire cancel answer ➢ 🔗 draft
- **K-1** · **Send Slack** the wire cancel answer to Ops · 🔗 draft
```

The act's icon takes the place of the link kind's (`[home] link_icons`) on that step. An item with no act draws as before. An older build ignores `act`: a thread file that stores it still loads, and its items draw as before.

A session's own turn takes an act too: `act` beside `next` in `reply`'s `progress` and in `set_progress`, from the same pairs, refused the same way. With it, `next` starts after the verb, as an item's move does. The turn's act is drawn wherever its `next` is:

- on the session's row: `- You · **Send Slack** to Ops: the wire cancel answer`;
- on an item that follows the session as its builder: the item's move is replaced by the builder's `next`, so the item's own act is dropped and the turn's takes its place;
- on On you, when the turn is the session's line to the operator.

A turn that a fact hydra holds decides (a status, an owed reply, an unanswered question) has its own next and no act. A turn of "you" with no act draws a warning in the result, as an item does, and one with an act draws no warning that `next` does not start with a verb. A stored turn from before has no act and draws as before; a pair this build does not know draws as no act.

### Holds

A hold records "do not do X until Y" on a thread (`ThreadMetadata.holds` in `threads.json`):

| Field | Meaning | Type | Bound | Example |
|---|---|---|---|---|
| `dont` | What not to do, in plain words. Prose for people and sessions — hydra does not enforce or block tool calls on it. | string | required, 200 chars | `don't deploy the new certs` |
| `until` | The reported fact or condition that lifts the hold. | string | required, 200 chars | `the bank grants the role` |
| `by` | Who lifts it: `"you"` (the operator), `"me"` (this session), or `{ external: "<name>" }`. | enum or object | required; `external` 40 chars | `{ external: "the bank" }` |
| `key` | Optional case or ticket key to attach the hold under on the board. | string | optional, 40 chars | `CERT-42` |

Holds are **owned by the thread**, never by a step, and have **no replacement field and no `null` clear**:

- **The `hold` tool:** `hold({ dont, until, by, key? })` sets one (`by` may be a bare name), `hold({ lift, reason })` lifts one, and `hold({})` lists the thread's. It posts nothing. Setting a `dont` that is already held never replaces it: an exact repeat (same `key`, `until` and `by`) changes nothing, and anything else is added beside the old hold, with the old one's `id` in the result so the session can lift it. Sessions that own a thread have it, restricted and write-confined ones included; `main`, guests and a protocol's private helpers do not.
- **Set & lift with progress:** pass optional deltas `add_holds: [{ dont, until, by, key? }]` and `lift_holds: [{ id, reason }]` inside `progress` (in `reply`, `set_progress`, or `hydra progress <platform>`). Omitting them, sending `progress: null` or `overview: null`, rewriting `overview.items`, or removing a case never drops a hold.
- **Same `(key, dont)` sent again in `add_holds`:** identical `until` and `by` is a no-op (keeps the same `id`, logs nothing); a different `until` or `by` updates the hold in place keeping its `id` and logs a new `set`. When several holds match (the `hold` tool can set them), only an exact repeat is taken; anything else refuses the batch and names their `id`s.
- **Bounds and refusals:** at most 12 active holds per thread (refused with the full list of active holds and their `id`s so the session can lift one). Text past its bound (`dont`, `until`, `reason` over 200 characters; `key` or `by.external` over 40) is refused with its length, never cut. An unknown or inaccessible `id` in `lift_holds` refuses the whole batch and lists this thread's active holds (with the same answer for real and fake ids where the caller has no authority). Only a `thread_owner` may change holds (`thread_guest` is refused; `main` cannot lift holds). If the progress itself is refused (for example missing `holder`), the error says explicitly that holds were NOT set/lifted; if a hold batch is refused when both `add_holds` and `lift_holds` were sent, both halves are named as not applied; if only `overview` is refused after holds applied, the refusal names the applied hold ids.
- **Persistence and start context:** holds survive handoffs, respawns, crash recovery, revives, resumes, and `/clear` (when a session restarts in a new thread because its old thread is gone, its holds move to the new thread with a log line). The session's first start context names its active holds (`id`, `key`, `dont`, `until`, `by` as `"the operator"` or `"this thread's session"`) with no extra turn; after `/clear` or a silent resume, active holds ride in a separate labelled `active_holds` metadata field outside the operator's message body (tracked per conversation so bridge reconnects do not repeat them). Killing a session without destroying its thread keeps its holds active and notes them in the kill result.
- **Ended threads and ancestor lifting:** active holds on an ended thread stay visible on the Home board in the `🛑 Holds` block, linked to the thread, until lifted or the thread is destroyed. Either the thread's own session or any unrestricted session above that thread by authority (live or ended) can lift them via `hold` or `lift_holds` (`list_sessions(include_ended: true)` and `hydra list --ended --json` expose ended threads' active holds and `id`s). Destroying the thread (or deleting it in the chat app) drops its holds and logs a `lift` with `reason: "thread destroyed"`.
- **On the board:** when a thread has no holds, both normal and small boards render identically to before. Active holds draw once per board (never repeated under multiple steps of the same case), shortened (`dont` to 80 chars, `until` to 60 chars), at most 3 per case followed by `and N more holds` linked to the thread, as `🛑 <dont> · until <until> (<by>)` (with `"me"` rendered as the owning session's name); holds that have no matching item or live on an ended thread appear in a `🛑 Holds · N` block. An operator ask is never dropped to make room for a hold.
- **History:** every set and lift appends a self-contained line to `<state dir>/progress/YYYY-MM-DD.jsonl` (`hydra progress-log`; `--holder` matches `by` too, and unkeyed builder holds stamp `for: [{ session, key }]`).

## The overview

What a session says about the work it carries, and how hydra draws it.

| Part | Who writes it | What it is |
|---|---|---|
| `lead` | the session, optional | The one thing that matters most, one line, 200 chars. |
| `items` | the session | The items above. Their order is hydra's (see Order). |
| headline | hydra | Counts the items by holder: `1 on you · 1 on me · 2 on others`. A zero is left out except on you. It counts items, never a builder's chip: a builder's need is the item's that names it. |
| groups | hydra | `🫵 On you`, `🤖 On me`, `🤼 On others`, and `Not started` (for items with `not_started: true`), in that order. On you is always there and says `nothing on you` when empty; the others appear only with items. |

The session sends `lead` and `items`. It never sends the headline, the groups, their order or their titles: they are derived, so the same words mean the same thing on every board.

## The session's own turn

The session's own row is already an item (`self`), so its turn is declared with the item's words. The top-level `progress` carries the pair an item has:

| Field | Meaning | Type | Bound | Example |
|---|---|---|---|---|
| `holder` | Whose turn the session's own next step is: `"you"` (the operator), `"me"` (this session), or `{ external: "<who>" }`. The same type as an item's `holder`. Required by the schema, so every reply says it. | enum or object | `external` 40 chars | `{ external: "legal" }` |
| `next_url` | Where `next` is done. Links `next`, as `move_url` links `move`. When `holder` is `"you"` and none is given, `next` links the reply that said it, else the session's thread, where the operator answers. | http(s) URL | 500 chars once encoded; a bad one is dropped and the reply says so | `https://github.com/o/r/pull/12` |
| `phase` | Where the case stands: one phase or two (one per track), from the closed set under Phases. Drawn on the session's row and followed by any overview item following this session as its builder. Kept across turn facts. Omitting it in a new progress object clears it; `progress: null` keeps it. | a phase, or a list of two | optional; invalid refuses the progress | `["fixed", "deciding"]` |
| `wait_until` | When the session checks again. Must include a time (date-only values are dropped). The session's soonest [wait](commands.md#a-session-that-waits-for-a-time), when it has one, is drawn and listed in its place. Drawn on the board as `⏰ checks again 5:23 PM` (with the weekday when not today, e.g. `Fri 9:45 AM`, and the date at 7+ days out, e.g. `Fri Jan 15 9:45 AM`) in the daemon's timezone until the time passes. Omitting it in a new progress object clears it; `progress: null` keeps it. | ISO 8601 date-time string | optional; invalid or date-only dropped with a note | `2026-12-25T17:45:00Z` |
| `meanwhile` | What the session is doing meanwhile while waiting. Drawn on its own line (`Meanwhile: <text>`). Omitting it in a new progress object clears it; `progress: null` keeps it. | string | optional, 200 chars, one line | `idle, nothing else to do` |

**Woken time (`woken_at`).** Not an input field. Whenever hydra delivers an inbound message to a session whose `wait_until` is set (excluding system notices and redeliveries), hydra stamps `woken_at` at the delivery chokepoint. While `wait_until` has not passed, the board draws `· woken 4:46 PM` beside `⏰ checks again …`. Keeping the same `wait_until` across a progress update (for example updating `meanwhile`) preserves `woken_at`; changing or clearing `wait_until` clears it. A wait hydra keeps has no `woken_at`: a message in between does not end it.

A row says it as `On you · <next>` or `On <who> · <next>` (on a Discord row, "me" is the session itself, so it says `On <session name> · <next>`), the next step linked. The row names the next step, so a declared row does not also draw `in_flight`. With no `holder`, or no `next`, the row draws as it did: in flight, then next. A declared `"you"` ends when the operator answers, as a `needs_you` line does: the row and the chip go back to saying nothing of the turn until the session says it again. The line is the session's own row, so it is not drawn on the session's own board once that board has an overview (the overview is the board), nor when an overview item is keyed as the session; a parent's chip still says it. A missing or unreadable `holder` is refused with the reason, and the last progress stays. `progress: null` keeps the holder with the rest. A folded child's chip on its parent's item adds `· On <who>` when the child's holder is not `"me"`. A parent's script reads each child's turn from `list_sessions` or `hydra list --json`: `holder`, `next`, `next_url`, `act` when the session sent one, `phase` (always a list of strings) when set (kept even when a hydra fact overrides the turn), plus `wait_until`, `meanwhile`, and `woken_at` (ISO 8601 strings) when set (typed ones are omitted when a fact hydra holds overrides the turn, matching the board; the time of a wait hydra keeps is not). A turn of `"you"` is one need of the operator: the `next` step, unless `needs_you` already lists something (those lines are the needs, as before). It makes the session's status Needs you, is listed in 🫵 On you and counted in the headline (linked to `next_url`, else the thread), marks a folded child with ❗, and keeps its age while the same `next` is sent again. The operator's answer ends it, as it ends a `needs_you` line; `list_sessions` and `hydra list --json` stop saying `"you"` then too.

## The effective turn

The turn a row, a chip, 🫵 On you, `list_sessions` and `hydra list --json` say is the session's declared turn (above) unless a fact hydra holds says otherwise. One function reads the facts (`effectiveTurn`, infra/home-status.ts); the first that applies wins:

| # | Fact hydra holds | Holder | Next | Ends when |
|---|---|---|---|---|
| 1 | The session's status is a dialog, Login needed, Usage limit, Plan approval or Resume prompt | `you` | What the status's button does: `Send /login`, `Dismiss usage limit`, `Approve plan`, `Resume from summary`, and `Answer the dialog` for a dialog hydra does not know (its button only presses Esc; the operator may need to answer it); linked to the session's thread | The status clears (it is read again on each board and each list) |
| 2 | The operator wrote a message that expects the session's reply and it is unanswered (the reply guard), unless the session declared a turn of `you` | `me` | `answer the operator` | The session replies, reacts to the message, or hydra escalates it to the operator; or the session ends |
| 3 | The session asked another session (`send_to_thread`, type `question`) that has not answered, unless the session declared a turn of `you` or declared a turn after it asked | `{ external: <that session's name> }` (read: `On <name>`) | `answer to my question`, linked to that session's thread | That session sends it a result or a question; or that session or the asker ends. With several asks open, the oldest shows |
| 4 | None | The declared turn | | |

Only the operator's own message arms rule 2: a coworker's message in the thread never changes the turn, and does not take away a reply the operator is still owed. Only rule 1 overrides a declared `you`, which stays the operator's need under rules 2 and 3; a declaration the session made after it asked (its progress is newer than the ask) is its latest word and wins over rule 3.

Rule 1 puts the turn on its own field of the row, as a need of its own: it counts in 🫵 On you beside the session's own `needs_you` lines and overview, with how long hydra has seen it wait (from the first read of that status; a restart starts the wait again), including for a session that never sent a progress. It leaves the session's progress as it sent it for everything that groups and folds: a session with no progress has none made for it, so a dialog adds a need and never moves a session in the board. A turn decided by 2 or 3 is not a need.

A session that owes its parent a report (the report guard) is the parent's turn waiting on it: the child's chip in the parent's overview says `Owes a report` while the chip names no other holder (the child's own turn is `me` or unsaid), and stops when it sends its result or question.

The asked session is drawn with `{ external }` and a link, not a new holder kind: to the turn, a session is one more place the move waits, as legal or a bank is, and a second kind would need its own schema, parser, group and wording for nothing the board does differently.

Two limits, both deliberate. Rules 2 and 3 are held in memory (the reply guard's pending replies, the asks): a daemon restart forgets them until a queued message arms rule 2 again, and the session's declared turn stands meanwhile. A session that never sent a progress has a turn line only for rule 1: any other fact would change how it folds on every message.

### An item follows its builder's turn

The owner chooses, and nothing is guessed. An overview item that sends a `holder` is **exactly as sent**, builder or not, at a login or not (one exception: a holder that names the item's own `builder` follows that builder's turn while it has one, keeping its own `wait_until` and `meanwhile` where the turn has none): it is the owner's word, as an owner's "approve the refund" is the operator's need whatever its builder is doing. An item that names a `builder` and sends **no holder** **follows** that session's effective turn (above: declared, or decided by 1–3) entirely: the holder, the next step as its move, `act`, `phase`, `next_url` as its move link, and its `wait_until`, `meanwhile`, and `woken_at`. Unlike the step fields, `phase` belongs to the case: the builder's `phase` wins when it sent one, and otherwise the item keeps its own (when the builder has sent no phase, on a second item for the same builder, or when the builder has no turn). Such an item is true to the second, not as of the owner's last overview: before, the owner copied each builder's turn into its items on a timer, and an item lagged its builder by minutes. The rest of the item stays as written (key, name, link, links, builder).

- **How long it has waited** is when hydra first saw that turn, never the builder's last progress: the first read of the status that holds it on the operator, the time of the question it asked, or the first send of its declared holder with that next step (sent again it keeps its age while the holder is the same and, unless the holder is someone else, the next step is the same, case apart; a record from before has no first send, so a turn of "me" or someone else counts from its last send once).
- **With no turn to follow** (the builder ended, is not under the owner, was disowned, or has none) the item waits on the builder: `{ external: <builder> }`, with the builder's own last next step as its move, or "no turn yet". A session lends its turn only to the sessions above it by authority, so an item is the same on every board it is on; one past the board's row cap lends none. A disconnected builder still lends the turn it declared; its status says it is disconnected.
- **One turn is followed once.** When two items follow one builder, the first (in the order sent) takes its turn and counts; the other reads "with <first key>", so the ask is one item's. A builder waiting on its owner (`{ external: <the owner's name> }`) is the owner's own move: "me".
- **The builder's own needs are its own.** Its `needs_you` lines and its status are listed in 🫵 On you under the builder's name, as for any session; nothing an item does hides them. Where an item following the builder says the same need (its status move, or its declared turn of "you" with the same words as a `needs_you` line, case apart), that need is counted and listed once, under the item.
- **The owner's row status** is what `needsOperator` says of its items as stored: an item that follows a builder is not read there, so an idle owner whose only need is a followed turn is Idle in the row and in `hydra list`, while its headline and the top 🫵 On you count that turn.
- `hydra list --json` gives such an item the builder's effective turn in the listed overview, so the list agrees with the board.
- `hydra list --json` also gives each session `items`: its overview items as the board reads them (the same function, `itemsOf`), for a script that checks them. Each is `{ key, name?, label?, phase?, holder?, not_started?, heldBy?, move, move_url?, url?, since, links?, builder?, wait_until?, meanwhile?, woken_at? }`: `phase` is a list of strings when set; `holder` is `"you"`, `"me"` or `{ "external": name }` after the builder's turn is followed (absent when `not_started: true`); a step held by a live session (one the board would draw, not a dead or gone one) is `me` and `heldBy` names that session; `since` is epoch ms (when it began waiting, else when hydra first saw it); `wait_until` and `woken_at` are ISO 8601 strings; `move_url` links the reply that asked it when the session gave none; `url` is the item's own page, given alone when the session sent the same `move_url`. The field is left out when the session has no items, and a session's own lines and decision cards are not in it.

## How a session states it

On any reply, in `progress`:

```json
{ "in_flight": "…", "next": "…", "needs_you": [], "holder": "you",
  "overview": { "lead": "…", "items": [ { "key": "…", "move": "…", "holder": "you" } ] } }
```

`overview` omitted keeps the last one; `null` clears it. `in_flight`, `next`, `needs_you` and `holder` are the minimal form: a session with one thing to say never needs an overview. The `reply` tool's schema text says this shape, so every agent that calls it inherits it.

In a quiet stretch, when its work moved but nothing is worth a message, a session sends the same `progress` with `set_progress`: the board updates and nothing is posted. It answers no one, so a message waiting for the session's reply still waits, and the reply guard escalates it as before. A later reply's progress replaces it; `progress: null` on that reply keeps it. A script the session runs can send the same object without the model: `hydra progress <platform>` reads it on stdin and sets it for the session whose environment the script inherits, and `hydra progress-log` reads the history of progress changes from `<state dir>/progress/` (details in [reference.md](reference.md#cli)). Main has neither: nothing stores main's progress.

This is a data shape that sessions send, not a language to parse, and it does not live in `hydra.toml`. Board state changes on every reply; the toml is the operator's rarely changed settings.

**What a session's progress keeps.** On the Home board a session's progress takes the place of its links. An overview left out keeps the last one, shown with the time it was sent; `overview: null` clears it. A `needs_you` line is answered once the operator writes to the session, and a need stays open while the session still sends it.

**Where an item links.** Every overview item, whoever holds it, links its act to the message of the reply that first carried it, when hydra has one: that is where the session explains it. An item with a `move_url` too keeps it as a second link right after the move, named for what it opens (`linkLabel`): `PR #12`, `Issue #4`, a Linear key, `Slack` for anything in Slack (a message, a thread, a draft), `thread` for a Discord thread, `task` for a maintenance task (`/maintenance_tasks/` in its path), else the host. An item with no carrying reply (set by `set_progress`, made before this change, or taking a builder's turn) links as before: its `move_url`, else its `url`. `hydra list --json` gives the session's own `move_url`, the second link when there are two.

**Where an ask links.** A `needs_you` line, the `next` of a turn of `"you"`, and an overview item held by `"you"` with no `move_url` link the message of the reply in which the session first asked them: hydra records that reply's link on the progress (`askUrls`; no new file) and keeps it while the line or item stays (an item is the same ask by its key and its `move`, case apart: a new `move` under the same key is a new ask). Only a reply in the session's own conversation (its thread, or a chat it is bound to) records one; a reply into another session's thread records none. The schema tells the session that the reply carrying a new ask states it in its own text, written to be read cold (the question first, then why, the options and its pick), because that is where the operator lands. One set by `set_progress`, which posts no message, has none and links the session's thread, as before. Nothing is posted and nothing is back-filled: an ask made before this change keeps its link to the thread. When the decision tool is on, a new line or item that reads as a choice (a "?", "whether", "default:" or "or", links apart) draws a warning in the reply's result, once, pointing the session to the decision tool; the warning is to the session, never a post to the operator.

**A board of one session's tree** draws that session's overview with no header line: the title names it, with no count, and a status other than Working, Idle or Needs you takes the header's place on one line. It has no Now/Next fields and no "as of" line, lists that tree only, does not name its own session, and has no On you block when the session's overview draws every item in its own row.

## How the default board writes every session

A session with no overview is read through the same language. `itemsOf(session)`:

| It said | It becomes | Notes |
|---|---|---|
| `needs_you` line | an item held by `"you"`: `key` is the session's name plus the line (so two needs of one session are two items, each with its own age), `move` the line, `since` when hydra first saw the line | Only a line the operator has not answered counts (`openLines`), and only one sent after the overview, if any (`linesAreNeeds`). Drawn without its key: the session's name is already on the row or the run. |
| `in_flight`, `next` | the session's own item held by `"me"`: `key` the session's name, `move` is `in_flight`, then `next: …` when set | At most one, drawn on its own line under the row's header: not in a group and not counted. An item keyed with the session's own name draws without the key; the header already says it. |
| a decision card waiting on the operator in its thread | an item held by `"you"`: `move` the card's question, `since` when it was asked, `decision` its id | Whatever the session's progress says, and with no progress at all: only an answer, a void or the card's expiry closes it. Named by its id, so a card and a line with the same words are two needs. The one fold: when the card's `case` (decision log) is, case apart, the `key` of an item held by `"you"` on any session of the board, the card draws no line of its own; that item is the line and keeps its own text, but its act links the card's message, where its buttons are; the item's own `move_url` follows the act as its second link (`· [kind ↗]`), as for any item with a message and a `move_url`. |
| an `overview` | its items, as stated | The session's own item is added only when the overview has no item keyed as the session. |

One rule fixes the counts: **the headline is drawn only for an overview the session stated.** A plain worker's derived items are what its row already says (its status, its own line); counting them again would put "1 on you" on a row marked Needs you.

## Grouping and order

By holder, always. A session may not declare `group_by` or `order`.

| Knob considered | Decision | Why |
|---|---|---|
| `group_by` | no | The operator reads the board for one question, "what is on me". A second axis is a second language to learn on every board. |
| `order` | no | Order is derived (see Order). |
| per-item `priority`, `status`, `due` | no | `holder` and `since` already say who and how long. |
| `then` (the step after `move`) | no | The default's own item joins `in_flight` and `next` in one `move`. Add the field when a stated item needs it. |

A knob is added when a real board needs it and not before. `group_by`, if it ever arrives, is a closed list that defaults to `holder`, so no session already sending items changes.

**Order.** Derived. The renderer sorts each holder group oldest first by `since ?? seen`; items with equal times keep the order the session sent them in. The same sort orders the all-sessions top block: each session's run lists its items oldest first, and the runs are ordered by their oldest item (`runsOf`, as #1172 does).

**Between boards.** Rows go what wants the operator first, then working, then idle, each by last activity. The all-sessions board has three blocks on top, one per holder, each gathered across every session: `🫵 On you` with every item held by `"you"` (and every `needs_you` line), `🤖 On me` with every item held by `"me"`, `🤼 On others` with every item held by someone else (and every session's own declared turn held by someone else), the holder's name in bold on each line. Each is one line per item, oldest first, a move with a `move_url` linked there too, no session heading between them. The chip at the end of a line is the builder when the item names one, else the session that sent it, linked to its thread; the board's own session (a board scoped to one session) has none. `🤖 On me` is titled with whose "me" it is: the scoped session's name on a scoped board, the agent's on the all-sessions one. A step held by a live session of the board (an `{ external }` holder naming one, as an item waiting on its builder does) is hydra's own, so it is in On me, and its line ends in the holding session's chip (the builder's own chip when the holder is the builder); On others is for people and systems outside hydra. The titles count every item (`🤖 3 on me`). One rule for all three: each group lists its items oldest first (so a wait past a day comes before a fresh one), ten lines for On you and five each for On me and On others, so the rows keep their room, and counts the rest as `+N more`, with how many of those are past a day when some are (`+5 more, 2 past a day`). An item is never folded into a row, which may not be drawn (idle over a day, folded to fit Slack's blocks, collapsed); a wait past a day is marked (`⚠ 1d`). On me and On others have no block when nothing is held.

Identity: On you merges a key held in two sessions (the oldest kept). On me and On others take each session's item as its own: two sessions holding the same key are two items. They are one only when a parent's item follows a builder (`builder`) and that builder carries the same key held the same way; the parent's is kept. A builder's own declared turn held by someone else is not a second line when one of its items, or its parent's item naming it, says the same move held the same way. A session's own declared turn of "me" is not gathered, or every working session would be in On me.

A row keeps its headline count and says `in the blocks above` when some of what it counts is listed there; an item a block lists is not drawn again in the row, and one the block could not list stays in the row when the row draws it.

## Roll-up

Builders roll up onto the items they work. A builder is a session under the one that names it (a descendant, by authority); the board shows it on the item it works, not as a row of its own.

- **Named builders.** A child named as some item's `builder` draws no row. It shows only as that item's chip: its emoji and name, a link to its thread. Its own item (the one the default writes from its `in_flight`) is the chip, not a second line.
- **Unnamed children.** Live children that no item names fold into one line on their parent's row: `+2 other builders: 🦀 crab · 🐙 octo`, each name a link.
- **A rolled-up child's trouble still counts.** What it holds for the operator goes to On you under its name and into the counts. Its status, when it is trouble (below), is drawn on its chip or on the fold line; the item that follows it is held by "you" while the child's turn is (an item follows its builder's turn, below), and that is the one count; a child that no item names reaches On you and its chip, and is not counted in the headline. A parent with no headline (it stated no overview) draws the same chip and fold line, and the child's asks still reach On you.
- **In a list of sessions** a row draws its headline, its On you items and its items that have a builder, so each builder is seen on the item it works.
- A `builder` that names no live session is drawn as text. Nested builders roll up the same way: a session goes to the nearest ancestor that keeps a row, however deep.
- **A child that sends an overview itself keeps its row**: its items are its own board, and its own children roll up into it. A child idle over a day that no item names stays in the idle line.
- **A parent that states no overview folds its children too**: any session with progress has an overview (stated or derived), so the sessions under it fold into it; only one that states an overview itself keeps its row.
- **Trouble is never cut.** An item whose chip carries a child's trouble or its lines is never cut by "+N more". When the row is still too long, the rungs run in this order, and the board is never left blank: (1) unpinned items go, their chips moving to the fold line; (2) the pinned items' words are cut at a word, to 120, 80, 50, 30, then 15 characters; (3) the pinned items' links go, and with them the link of their move (`move_url`); (4) only the fold line is drawn, with every child, its trouble and its ❗, each `↳` line cut at a word, and at the last the lines themselves go while the ❗ stays. Rung 4 draws the items no more: the row says "+N more" and the children are the fold line's. A need is still on the board's top On you wherever the board has one.
- **A chip the cut took.** A chip cut with its item, or one naming a session that keeps its own row, goes to the fold line; this holds for a session that is not a descendant too.
- **The fold line** lists children in trouble first, then the rest, most recently active first. A child that Needs you with no open line has its chip read `(Needs you) ❗`; it is in the headline only through the item that names it.
- **The On you group** is left out of a stated overview that has no item held by you when a child is asking: the child's chip says so where it sits, and the headline reads `0 on you` until an item is held by you.
- **Other PRs.** When items hold some of the session's watched PRs, the rest stay in one line labelled `Other PRs:`.

## Layouts

Three layers. **Data** makes **modules**, modules make **layouts**, and each surface picks one:

1. *Data*: sessions, turns, needs and items (the sections above).
2. *Modules*: a row, an item line, a holder group, the tree, an overview. Hydra writes them; a config cannot.
3. *Layout*: an ordered list of modules from a closed list: `on_you`, `on_me`, `on_others`, `tree`, `idle`, `recent`.

The two modules that are lists of sessions: `tree` is every live session, each drawn once, a session's row with its children under it (Slack) or with its builders rolled into the row (Discord); `idle` is the sessions idle over a day, on one line.

| Surface | Reads as | Default layout |
|---|---|---|
| Discord `/action_items` | what waits on you, on me and on others | the three holder groups; `[home.discord]` may add modules |
| Discord `/sessions` | where every session is at | `tree`, `idle` (`recent` is opt-in), rows with builders rolled in; a fixed layout, not configurable |
| Slack Home tab | the classic board, plus a Specialists section when hydra.toml declares any | not a layout: `[home.slack]` opts in to the same six, children nested |

```toml
[home.slack]
layout = ["on_you", "on_me", "on_others", "tree", "idle", "recent"]   # opt in; the three holder groups are required, the rest optional
tree_root = "lead"                               # root the tree at one session (needs "tree")

[home.discord]
layout = ["on_you", "on_me", "on_others"]

[specialists.ops]
home_layout = ["on_you", "on_others", "on_me"]   # the order of the three holder groups its overview draws
```

**The three holder groups are required in every layout**, as On you always was: config sets their order (On you first) and may drop `tree`, `idle` and `recent`, never On you, On me or On others. Every held item is then in a board-wide group, whatever happens to its row (idle over a day, folded to fit Slack's blocks, cut, or not drawn at all). What a layout leaves out is counted in one line (`+N idle`, `+N working or idle` with no `tree`, `+N recent`, then "(not in this layout)"), so a session or a finished thread is never gone uncounted; a session in trouble is always drawn, with or without a `tree`: on its row, or, with none, as an item in the group of whoever must act (see "Trouble is an item"), and every need is listed in its group. A specialist's `home_layout` sets the order of the three holder groups its own overview draws (all three, once each; it cannot name the tree), for the session of the specialist it acts for. `tree_root` draws one session's subtree; any other session in trouble or holding a need is still drawn, and the rest are counted (`+N more outside <root>`). The root always has its own row, and a session is folded only into a row that stays on the board (the root's tree, and the sessions outside it that are in trouble or hold a need), so none is lost under a row that is not drawn. The name matches in any case; one that names no live session (ended, renamed, past the rows read) draws the whole tree and says so on the closing line (`tree_root <name> is not live: every session is drawn`). On a board that nests, a builder an item names is a link to its session by name, in On you and in a row alike, never a chip; a guest reviewer in its host's thread is drawn under the host, and a subtree is on the idle line only when every session in it is idle over a day.

What a layout may **not** do is a load error with the reason (`config/load-home.ts`, one test each): draw raw text (`text`, `title`, `header`, `footer`), group by anything but holder (`group_by`, `sort`, `order_by`), drop On you, On me or On others, or hide a need, a session in trouble, a wait past a day or the count of what was cut. A key it names that the loader does not know is refused too.

**Slack's block cap.** A Home tab holds 100 blocks. When the tree does not fit, the deepest Working or Idle rows are folded into a count (`+N working or idle sessions folded to fit Slack's block limit`), deepest first and, among those, idle first. A row in trouble, waiting on the operator, or holding an item for the operator is never folded. The page is bounded at every level: if only those remain, the dividers go, then Recent (counted: `+N recent not shown to fit Slack's block limit`), then the sessions under the widest row are named on one line (links only, those in trouble first; the rest counted), then the last roots are named the same way.

### Trouble is an item

A session in trouble (a login, a dialog, a usage limit, plan mode, a resume prompt, Blocked, Disconnected, a crash, a Needs you with nothing to say: each carries a `⚠ <state>` tag) is drawn as an item, not as a section. Where a layout has no `tree`, the item is `⚠ <state>`, the move that fixes it (`Send /login`, `Unblock the session`, `Recover the session`, `resume it (it crashed)`), and how long it has waited, in the group of whoever must act: the operator, by default. With a `tree` the trouble stays on the session's row. Where an item already carries the session's turn (a parent's item naming it as builder), that one item takes the tag in front of its own label (`⚠ Login needed · in review`): a trouble is one ⚠ item, never two and never none. Most of these were already On you items (the operator statuses and crashes); Blocked, Disconnected and a silent Needs you gain one. Slack cuts a group to its section's room and counts the rest (`+N more`), so a trouble item can be counted and not named there when a board has more asks than fit; Discord draws On you whole.

### Item lines

`line` is the order of an item's fields, left to right, for every item a surface draws as a line. It orders fields and adds no text.

```toml
[home.discord]
line = ["key", "name", "label", "holder", "move", "since", "builder", "links"]   # the default

[home.discord.on_you]                       # one module, its own order; also on_me, on_others, tree (the items in a session's row)
line = ["since", "key", "name", "label", "holder", "move", "builder", "links"]
```

The fields are `key`, `name`, `label`, `holder`, `move`, `since`, `builder` and `links`, each once. `holder`, `move`, `since` and `builder`, and one of `key` or `name`, are what the board never hides, so a line that leaves any out is a load error naming it (`hydra config check`); `label` and `links` may be left out, and so may whichever of `key` and `name` the line does not need (a line with only `name` names an item that has none by its key). On Slack a `line` with no `layout` draws nothing, since the Home tab is the classic board until `layout` is set: `hydra config check` warns. A `key` beside a `name` reads as one (`NOCF-123 Jwt upgrade ipseity`); every other field is set off by ` · `. A module table takes only `line`. An older build refuses these keys as unknown rather than ignoring them.

### A small board (`size = "small"`)

`[home.discord] size = "small"` draws `/action_items`'s holder groups the way a small hand-off feed draws a case (see "Small" under Hand-offs): each case is a block, and its steps are numbered under it. Discord only: Slack's Home tab keeps its own layout, and `size` there is a load error.

```toml
[home.discord]
size = "small"   # the default, "normal", is a line per item
```

- A group's title counts cases, not items: `🫵 On you · 2 cases`.
- A block's head starts with the emoji of the session the case rolls up to (its builder, else the session that sent it), as the feed's does (`🐺 [NOCF-142]`), then the case's key (linked to its page), its name, its phase's dot and tag, and the builder: everything a line would say once, said once for the case. The head takes the case's own item, else the first. A case whose steps two people hold is drawn under each and counted once.
- A case is keyed by the session it rolls up to. Steps of one case (`INC-6001`, `INC-6001·2`) are one block, the PM's item that names a builder and the builder's own steps included; two unrelated sessions that use the same key are two cases. Where the builder's own steps are in the block, the PM's restatement of its ask is not drawn again, and a move said twice is drawn once.
- Each step is on its own numbered ◦ line, a level in: its act, its move, then ➢ and where it is done. That link draws the act's icon, else its kind's icon (link icons, below), else a short word and ↗ (`link ↗`). A small board never names a link by its host.
- `⚠ 2d` follows a step that has waited a day or more, and nothing follows one that has not.
- A case a Slack tag opened, keyed `TAG-<message ts>`, is headed "Slack ask" and its name, not the timestamp.
- A need with no key (a session's line) is a block of its own, one line.
- A decision card is a step under its case (the card's `case`): `**Decide** <question> ➢ 🗳️ card`. Cards with no case are the last block, headed `🗳️ **Decisions**`.
- An underscore inside a word (`DRY_RUN=1`) is drawn as written: Discord would draw its escape as a literal `\_` inside a link.
- On others heads each person with their own line, as the feed does (``🌐 `External` **Thomas** ›``, or 🤖 and the name for a live session), with their cases a level in.

```
## 🫵 On you · 2 cases
🧭 INC-6001 **Wire cancel** · 🟠 `fixed · deciding`
⠀⠀◦ ❶ **Decide** pick the refund path ➢ 🗳️ card · ⚠ 2d
⠀⠀◦ ❷ **Send Slack** send the cancel answer to Ops ➢ 🔗 draft
🧭 Slack ask **Fee question**
⠀⠀◦ ❶ answer the fee question ➢ link ↗

## 🤼 On others · 1 case
🌐 `External` **Thomas** ›
⠀⠀🧭 INC-6002 **Bank file** · 🔴 `investigating`
⠀⠀⠀⠀◦ ❶ confirm the file was sent
```

`/sessions` and the items in a session's row keep their lines. An older build refuses `size` in `[home.discord]` as an unknown key; it does not ignore it.

### Filtering `/action_items` by holder (`who`)

Discord's `/action_items` takes an optional `who` text option (with autocomplete for the holders currently holding items) to show everything one holder owes in full, oldest first, without the 10- and 5-line caps and reading every live session (past the 40-session cap and sessions idle over a day alike). Without `who`, `/action_items` behaves exactly as before.

- `you`: everything waiting on the operator (On you items, `needs_you` lines, every open decision card including multiple cards on one case, and sessions in trouble).
- `me`: everything hydra's live sessions hold.
- Any other text: matches external holder names (case ignored). An exact case-insensitive match wins; if none matches exactly, every partial substring match is shown, each under its own heading (`## 🤼 <Holder> · N`, or `N cases` when `size = "small"`). When a parent and its builder name different external holders on the same key, both are kept so neither holder reads as empty.
- No match: one line saying nothing matched (query trimmed to 100 characters) and listing the holders that currently have items. Whenever the query names a live session (whether or not it also has turns in On others), hydra notes how many of its items are under `me`.
- Works with `scope`: inside a session's thread (without `scope: all`), `who` covers only that session's tree and says so in the heading (including `who:me`) or no-match line. When `not_started` items exist in scope, the footer notes their count. In small mode, oversized blocks (such as many keyless decision cards) split across rows instead of clipping without a count, and the title counts decision cards alongside cases. Discord's own page limits still apply; past them, the footer counts how many items, cases, or cards did not fit. Access is unchanged: the operator only (including in-memory autocomplete), shown to them alone.

### Link icons

A link names what it opens (`PR #12`, a Linear key, `thread`, the host; `Slack` for any Slack host, an Enterprise Grid one such as `acme.enterprise.slack.com` too). Two kinds also draw an icon before the link, outside its text, and then no ↗: anything in Slack (🔗) and a maintenance task (⚙️). This holds on the board and in every feed, on both surfaces:

- **K-2** · [send the reply](…) · 🔗 [Slack](…)
- ⠀⠀⠀⠀◦ ❶ [Run the catch-up](…) ➢ ⚙️ [task](…)

Every other link keeps its name and, as a direct link, ↗ (`· [PR #12 ↗](…)`). `[home] link_icons` changes a kind's icon:

```toml
[home]
link_icons = { slack = "🔗", task = "⚙️" }   # the defaults; a kind left out keeps its default
```

An icon is one plain emoji, which both platforms draw. A kind hydra does not know, spaces or markup, and a custom emoji (`<:name:id>` draws only on Discord) are a load error naming it (`hydra config check`). An older build refuses `link_icons` as an unknown key; it does not ignore it.

### Ticket links

`[tickets]` says where a ticket key opens. It is off until `url` is set; nothing else about the board changes.

```toml
[tickets]
url = "https://linear.app/acme/issue/{key}"   # {key} exactly once; http(s)
key = "[A-Z][A-Z0-9]+-\\d+"                      # what a key looks like; this is the default, so leave it out unless yours differs
```

It reaches two places: an item whose `key` is a ticket key and that sends no `url` takes the ticket's page (so its key is the link, first on its line, on both surfaces), and Discord links the ticket keys in a session's own line (its description). An item that sends a `url` keeps it. A key inside a longer word is not a key, and a bad `url` or `key` is a load error naming it (`hydra config check`). An older build refuses a `[tickets]` table as an unknown key; it does not ignore it.

## Feeds

`/action_items` says where things stand. A feed says what moved, as it moves, so you need not open each thread. It is off until you declare one. Its lines go to one channel, or each session's lines to that session's own thread; for both, declare two feeds with the same scope, each on or off on its own:

```toml
[feeds.oncall]
place = "200000000000000001"      # a channel or thread id (or a channel as discord:<id>); its readers see every line
scope = "under:oncall-pm"         # only the sessions under that specialist, at any depth
style = "handoffs"                # only when a step changes hands (below); leave it out for every change, old → new

[feeds.oncall-own]
place = "own"                     # each session's lines in its own thread: open a session's thread and its changes are there
scope = "under:oncall-pm"
style = "handoffs"
```

| Scope | Whose lines |
|---|---|
| `all` | Every session's. |
| `specialist:<name>` | That specialist's own sessions, and every session under them. |
| `under:<name>` | Only the sessions under that specialist, at any depth; never its own. For a specialist whose items follow its builders' steps, its own lines would repeat theirs: `/action_items` shows where it stands. |

A line is an item's line with what changed as old → new, and the session at its end:

- [ENG-128](https://linear.app/acme/issue/ENG-128) **Refund export** · `investigating` → `fixing` · On me → On you · 🦦 otter
- **otter** · On me → On you · merge the fix → approve the refund

| Line | When |
|---|---|
| An item | It is `new`, it is `removed` (the session no longer sends it), or its holder, label or move changed. The same key with another holder is the item changing hands, one line. An item that follows its builder (it sends no holder) reads `On <builder>`; the builder's own turn is the builder's line. |
| A session's turn | Its declared `holder` or `next` changed. The line is named by the session. A field that was cleared reads `none`. |

In a session's own thread a line leaves out the session at its end, since the thread is that session's; the rest is the same. Only a session that owns its thread has one: main and a guest in another session's thread post nothing for an `own` feed. Nor does a restricted specialist: its thread is a conversation with other people, who are not to read whose move it is or your tracker's links. The daemon log says so once for each. A session that ends inside its minute still posts its last lines in every channel feed. Its own thread gets them only when a successor holds it (a handoff, a respawn): a kill that ends the thread archives it, and a post would open it again.

Changes gather for a minute from a session's first one, then post together (a long report takes several messages): each line says the first and the last state, and what went back to where it was says nothing. The fields come in the order of the surface's `line` for `tree`, and a ticket key links as on the board.

A feed says how turns and items change as sessions report them. It leaves out `needs_you` lines and decision cards, and what hydra sees for itself (a dialog, a login, a crash, your answer ending a need): those are on the board. A new session in a thread (a handoff, a respawn) is compared with what the thread's last session said, kept for a week: an item it still carries is not `new`, and one it has not spoken of yet is not `removed`. A session in a new thread (a fork, a spawn) has every item `new`. The minute is held in memory: a daemon restart inside it drops those lines.

A place that is not a channel or thread of the platform the daemon runs on posts nothing, and the daemon log says so once; one that is gone or that the bot cannot post in fails each time, in the log. `hydra config check` refuses a malformed place (`own` is the one word it takes) and a specialist that is not declared, and warns about a place that is not a channel under `[places]` (a Discord thread always gets the warning: its id does not say its channel; `own` never does).

### Hand-offs (`style = "handoffs"`)

A feed with `style = "handoffs"` posts only when a step changes hands, or a case opens or closes, and then says who holds the case's steps now. A case is an item's key before any `·<n>`: a session that gives each step of one case its own key (`INC-6001`, `INC-6001·2`) carries them as one case.

- 🦦 [INC-6001](https://acme.slack.com/archives/C0D01P3S8E4) **Payments catch-up**
  - 🫵 **You**
    - ❶ [Start the two catch-up dry runs](https://acme.example/tasks/catch-up)
    - ❷ [Start the incoming sync dry run](https://acme.example/tasks/sync)
  - 🤖 **otter** › [Check the first new error](https://github.com/acme/app/pull/12)

| Part | What it is |
|---|---|
| The case | The session's emoji, then the case's key and name as the board's line draws them: the key linked as the board links it (its item's `url`, else its ticket), the name after it in bold. The name and the `url` are the case's own item's (the one whose key is the case's), else the first item's that has one. A key with neither is in bold alone. |
| A holder | 🫵 **You**; 🤖 and the name of a hydra session (a step held by `me` names the session it is on, never "me"; an item that follows its builder names the builder); 🌐 and the name of anyone else. You first, then sessions, then everyone else. |
| Its steps | A step a session asked of you in a reply links to that reply, where it is explained, and its `move_url` follows as a second link named for what it opens (`· [PR #12 ↗](…)`); any other step links to its `move_url`. One step follows the holder after ›; two or more go on their own lines, numbered ❶ ❷ ❸ (`numbers = "keycaps"`: 1️⃣ 2️⃣ 3️⃣). |

| What moved | What it posts |
|---|---|
| A step went to another holder | The case, and each holder that took a step, with every step it holds now. The holder that gave it is not shown. |
| A case opened (its first item) | The case with every holder. |
| A case closed (its last item went) | One line: 🦦 [INC-6001](https://acme.slack.com/archives/C0D01P3S8E4) › ✅ done |
| A step reworded or relabelled, a step that stays with its holder, a step that ends while its case goes on, a session's own turn | Nothing. |

#### Small (`size = "small"`)

`size = "small"` draws the same cases smaller and quieter: no list, each holder's name followed by ›, with `External` before the name of anyone outside hydra, and every step on its own ◦ line, numbered even when it is the only one. Its direct link follows after ➢. On Discord every line is subtext (`-# `); the indent is the braille blank (U+2800), since Discord trims leading spaces. The links, the holder order and what posts are as above.

```
-# 🐺 [NOCF-142](…)
-# ⠀⠀🫵 **You** ›
-# ⠀⠀⠀⠀◦ ❶ [Send the Slack draft asking Thomas to check the 12/7 debit](…) ➢ 🔗 [Slack](…)
-# ⠀⠀🌐 `External` **Thomas** ›
-# ⠀⠀⠀⠀◦ ❶ [Confirm the 12/7 debit was not refunded](…)
-# ⠀⠀⠀⠀◦ ❷ [Reply in the thread](…)
```

On Slack it is the same tree at the usual size: Slack's only small text is a context block, which reads Slack's older markup, not the Markdown a feed posts, and holds 3,000 characters. The default, `size = "normal"`, is the nested list above.

The window, the scope and the place are the same as for every feed; `numbers` and `size` are refused without `style = "handoffs"`. An older build refuses `style`, `numbers` and `size` as unknown keys; it does not ignore them.

## What is never hidden

One command answers one question, so the session tree is `/sessions`, not part of `/action_items`. Moving it hides no need: a layout without `tree` draws every session in trouble as one item under On you (see "Trouble is an item"), and a layout without `on_you` still lists what the operator holds, so a session in trouble or whose effective turn is the operator's is an item in `/action_items` and a row in `/sessions`. `gateways/__tests__/home-commands.test.ts` pins it. Discord goes further: it draws On you, On me and On others whole (`HomeDrawing.uncut`), a session's run of lines being one row, and the pages take as many embeds as that needs; only when the pages run out do rows come off the end of the board, On others and On me before On you, counted in the "Not shown" line.

1. **An ask of the operator reaches On you.** Every item held by `"you"` is drawn at least once: in the top block or in its session's row. Cut last, and a cut is always counted (`+N more`). The same holds for On me and On others: each item is listed or counted.
2. **A session's trouble.** Trouble is any status but Working or Idle: Needs you, Blocked, Login needed, a usage limit, plan mode, a resume prompt, another dialog, Disconnected. It is always drawn: on the session's row, or, for a rolled-up child, on its chip or the fold line. Where the layout has no `tree` there is no row to carry it, so the trouble is an item ("Trouble is an item"). With a `tree` it stays on the row. The board's own header-less row drops only the quiet three (Working, Idle, Needs you: `OWN_QUIET`), because its On you group carries a need; the rest it draws in the header's place.
3. **A stale progress** flag stays last on the row.
4. **A wait past a day** carries its mark, in the block, in the items and in rows alike.
5. **What was cut.** Any item left off for room is counted in a line saying how many.

## Examples

### The oncall PM board

The PM sends:

```json
{ "overview": {
  "lead": "Two incidents open; one needs your call.",
  "items": [
    { "key": "INC-2041", "name": "Stuck wire", "move": "Choose: wait or reroute", "holder": "you", "since": "2026-12-15T09:00:00Z" },
    { "key": "INC-2043", "name": "Late file", "move": "Verify the fix in staging", "holder": "me", "builder": "worker-a", "links": ["https://github.com/o/r/pull/12"] },
    { "key": "INC-2044", "name": "Bank hold", "move": "Release the hold", "holder": { "external": "the bank" }, "since": "2026-12-16T10:00:00Z" }
  ] } }
```

Drawn on its own board (title `pm's board`, no header line):

```
1 on you · 1 on me · 1 on others
Two incidents open; one needs your call.
🫵 On you
- **Stuck wire** · Choose: wait or reroute · ⚠ 2d
🤖 On me
- **Late file** · Verify the fix in staging · 🛠 worker-a · PR #12 ✓
+1 other builder: 🦀 worker-c
🤼 On others
- **Bank hold** · Release the hold · the bank
```

### A plain worker

`progress: { in_flight: "porting the parser", next: "tests", needs_you: ["pick the split"], holder: "me" }`, no overview, becomes:

| key | move | holder |
|---|---|---|
| `worker-b` | `pick the split` | `you` |
| `worker-b` | `porting the parser · next: tests` | `me` |

Drawn as a row of the all-sessions board (the need is listed in the top block, so the row does not repeat it):

```
🔧 worker-b — parser port · 3m ago · Needs you
- porting the parser · next: tests
```

### The all-sessions board

```
Active Sessions
🫵 2 on you
**worker-a**
- sign the form · ⚠ 3d
**worker-b**
- pick the split

🔧 worker-b — parser port · 3m ago · Needs you
- porting the parser · next: tests

🧭 pm — oncall · 5m ago · Working
**1 on you · 1 on me · 1 on others**
🫵 On you
- **Stuck wire** · Choose: wait or reroute · ⚠ 2d
- **Late file** · Verify the fix in staging · 🛠 worker-a · PR #12 ✓
```

## Edge cases, decided

| Case | Decision |
|---|---|
| The same key in two sessions | The top On you lists it once, the oldest kept, its chip that session. On me and On others list it once per holder, the oldest kept; a session's row draws the item itself only when the block did not list it. |
| `builder` names a live session that is not a descendant | The chip is drawn; that session's row is not rolled up. Roll-up applies only to descendants. |
| A finished builder | A plain-text chip with no link, and not counted in `+N other builders`. |
| A board of one session | The same roll-up applies. |
| A compact row | Links and CI marks are drawn inline, as on full rows. |
| Two items name the same builder | The chip is drawn on both. If both follow it, the first takes its turn and the other waits on the builder. |
| `items: []` | Still the session's statement: no own item is derived, and the headline reads `0 on you`, as today. |
| Order among unnamed children in `+N other builders` | In trouble first, then most recently active first. |
| A `name` over 28 characters | The overview is refused and the reply is told why; never cut. |

## What changes in today's renders

Everything not listed draws as today. The code PR pins each line below with a golden diff.

| Today | After | Why |
|---|---|---|
| A default row's `Now: X · Next: Y` | `- X · next: Y` | One item line, nothing to decode. |
| A default row's `Needs you: text` line | no line on the row while the top block lists it; on the row when the block cut it (`+N more`) | Same rule as a stated item: drawn once, and never nowhere. |
| A stated row's `🫵 On you` title and `+N listed above` when the block lists every item | headline only | The headline counts them; the title and the aside say it twice. |
| A stated row's Now and Next lines | the session's own item, `- X · next: Y`, first under the header | Same shape as the default; today the lines follow the overview. |
| A plain row's Needs-you lines under its overview | an item in the row's `🫵 On you` group | One drawing for every session. |
| A parent that states no overview | folds the sessions under it into `+N other builders` | Everything rolls up, stated or not. |
| A row that cannot fit all its needs | counts what it cut (`+N more`) | Today a default row dropped its last lines without saying so. |
| Sessions that name each other as parent (a cycle) | a member that sends an overview keeps its row, and the others fold into the nearest one that does; if none sends one, the first member read that has progress and isn't idle over a day keeps its row (the board's own session first, then one that needs the operator, then the most recently active) and the others fold into it | A cycle has no ancestor to fold into; at least one row must stay. |
| A session folded into one that is itself folded | the row that is drawn: it follows its parent up to the nearest session that keeps a row | A chain of rows with no overview drew the grandchild nowhere. |
| A row's own item on the board's own row, when it states an overview | not drawn | The overview is the board; its lead and items say what the session is on. |
| A row's own line when the row is too long | cut at a word, down to 50 characters, before any item is cut | The asks under it are what the operator needs; the own line is the cheapest to shorten. |
| A plain row's CI line | `Other PRs:` only when an item above it holds a PR link | With none above, nothing is "other". |
| A PR link | the same link with its CI mark when the session watches it | The CI result rides on the link it is about. |
| An item | gains `name` and `builder` | New fields. |
| An item held by others | `… · move · the bank`, the holder after the move | One fixed order of parts; today the holder is drawn before the move. |
| The same key in two sessions | two entries in the top block, each under its own session's run | Today the block merges them into one (the oldest kept). |
| Links and CI marks on a compact row | drawn inline, as on a full row | Today a compact row drops them. |
| Items in a group | sorted oldest first by `since ?? seen`, ties as sent | Order is derived; today it is the order sent. |
| The board as several embeds, each titled | one card: each module a `## ` heading in one description, split only where Discord's limits force it and then at a module boundary | Pattern 15 of the [session-state language](session-state-language.md): a module is not split when it fits, and one that runs on says `(cont.)`. |
| A status word on every row (`Working`, `Idle`, `Needs you`, ...) | the word only when the session is in trouble (`inTrouble`: today every status but Working and Idle) | Pattern 11: a quiet status says nothing the row does not. Narrowing trouble to what hydra holds is change two. |
| The `N on you · N on me` headline over a stated row | not drawn | Pattern 16: the groups count it once. |
| `Other PRs` with no label, and bare ✓ ✗ ⏳ | `PRs:` / `Other PRs:`, and a legend line of the marks drawn | Pattern 17. |
| The 🤖 group titled `On me`, and the groups' counts as `N on you` | Discord now: every group `🫵 On you · N` (`· nothing` when empty), `🤖 On me (<agent name>) · N` (the bot's name on the platform), in a session's own board too. The Slack gateway keeps today's titles until its own numbered change | Pattern 4, the operator's word: one word on every view. On a session's row "me" is that session, never the bot. |
| A session in trouble, on a layout with no `tree` | one item in the group of whoever must act (the operator by default): `⚠ <state>`, the move that fixes it, how long it has waited. There is no "⚠ In trouble" section | Drawn twice made the board say each ask twice, and a section named for trouble held rows that only waited. Trouble is a mark on an item. |
| The order of an item's fields | `line` per surface (`[home.<surface>] line`), overridable per module (`[home.<surface>.<module>] line`); the default is `key name label holder move since builder links`. Discord now puts the key first, as Slack already did | A line orders fields and adds no text; a field the board never hides cannot be left out. |
| A row whose session sent items | those items, one line each, under the row's header; no turn line of its own, no `On you · 1` title (Discord) | The holder groups are the board's outer level; the turn said the same ask the item says. A row with no overview keeps its turn line. An item held by someone else carries its holder's name on its line. |
| The key of a named item | first on its line (`- KEY **name** · …`), as on Slack | One order on both surfaces; a key with no page is plain text. |
| A child session's row | no row when an item names it (its chip); unnamed children fold into `+N other builders: …` | Everything rolls up; each builder is still seen on the item it works. |

## Words

Each new word is checked against the question it answers, the words already earned, and every place it is met (key, tool schema, board, doc).

| Word | Question | Held | Notes |
|---|---|---|---|
| Item | What is one thing the session carries? | kept | Is `OverviewItem` in code today; the glossary says **Item**. |
| Holder | Who does the move wait on? | kept | Earned in #1166. `you`, `me` and others (the field `external`): the operator's three. |
| `name` | What words does the operator read for it? | new | `key` identifies, `name` reads: `INC-2041` and `Stuck wire`; the line leads with the name and ends with the key. Not the session's name, which is `builder`'s value. |
| `builder` | Which child session carries it? | new | A child may also test or review; the item only says who carries it, and `builder` is the operator's word. |
| Home board | What does the operator read? | kept | `HomeBoard`: one session, one tree, or every session. |
| Overview | What does one session say it carries? | kept | `lead` plus `items`; the headline and groups are hydra's. |

Grep before naming: `holder`, `overview` and `lead` exist in `shared/home-board.ts`; `item` is `OverviewItem`; `builder` and `name` are not item fields in the code today, and the session registry uses `name` for the session, so an item's `name` is always read as the item's own.

## Slack's Home tab

With no `[home.slack]`, the Slack Home tab is a frozen copy of how the tab looked before this language: sessions as rows with a status button, a progress block (in flight, next, needs you), watched PRs with their CI mark, and the finished sessions under Recent. It reads session data (`app/home-classic.ts`), plus hydra.toml and the clock's jobs for the section below, and draws it in `gateways/slack-home-classic.ts` from its own board type (`shared/home-board-classic.ts`), sharing no board code with `shared/home-board.ts`, so a change to the board above cannot change the tab. Its golden file, `gateways/__tests__/fixtures/slack-home-classic.golden.json`, is the tab as it was drawn. Setting `[home.slack]` replaces it with the board above, drawn in Block Kit by `gateways/slack-home.ts` in the layout set. One section was added to it since: when hydra.toml declares specialists, **Specialists** stands under Active Sessions, one permanent row each (next scheduled run, last run that opened a thread, or when a shared one was last sent a message, linked to that thread, and the status button and asks of its live session, or a row for each when several run). A specialist's sessions are then left out of Active Sessions, its count and Recent; the sessions a specialist spawns stay in Active Sessions, naming their parent. With no specialist declared the tab is the frozen copy. `[home.slack]`'s layout has no such module. The two differ in their status words: the classic tab says "Your turn" and "Parked", the board says "Needs you" and "Idle".
