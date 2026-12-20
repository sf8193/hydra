# The session-state language

One language for three jobs: how a **session reports** its state, how **hydra decides** what is true now, and how **any surface shows** it. Home, Slack's Home tab, a thread's title, `list_sessions` and `hydra list` are each a configuration of it. They pick patterns and invent no words.

It absorbs [home-board-language.md](home-board-language.md), which stays as the detailed contract of the board until each of its sections is carried over (the table [at the end](#where-each-home-board-language-section-went)).

The bar, from the operator: one canonical name per concept; **never stale**; high signal; legible on a phone; ergonomic for each layer's reader.

## How to read it

A pattern is a named answer to a problem that keeps coming back. Larger patterns are made of smaller ones: each names the ones it **needs** (↓) and the ones that need it (↑). The two lists are one relation read from either end, and an arrow in the diagram runs from a pattern to one it needs. Every pattern needs 1, which the lists leave out.

| Layer | Built for | Its question |
|---|---|---|
| Foundation | everyone | What holds everywhere? |
| Report | the agent writing its state | What do I say, and how? |
| Decide | the code | What is true now, and who owns each fact? |
| Show | the operator, on a phone | What needs me, what is moving, who has it? |
| Configure | whoever sets it up | What may be chosen, and what never? |

Each pattern ends with a **Built** line: *built today*, *partly built* or *to build*, with the file and line that show it. Lines are as of this writing; the name of the function is the durable pointer.

Each pattern also says how it **shows** in the registers the same word must hold in: the schema field a session sends, the code that owns the fact, the words drawn, the `hydra.toml` key, and the glossary word ([concepts.md](concepts.md#core-abstractions)).

```mermaid
flowchart TD
  subgraph Report["Report: the session"]
    p4["4 The turn"] --> p6["6 Items"]
    p5["5 A need is a question"] --> p6
    p25["25 A need reads as an act"] --> p6
    p7["7 A claim expires"]
    p8["8 Children report by turn"]
  end
  subgraph Decide["Decide: hydra"]
    p9["9 The effective turn"] --> p10["10 One status vocabulary"]
    p10 --> p11["11 Trouble is a fact"]
    p12["12 Durable facts"]
    p13["13 Freshness from activity"]
  end
  subgraph Show["Show: the surface"]
    p14["14 Needs lead"]
    p15["15 One glance"]
    p16["16 Derived once, drawn once"]
    p17["17 Every mark explains itself"]
    p18["18 The tree is authority"]
    p19["19 Live, or stamped"]
  end
  subgraph Configure["Configure: the setter"]
    p20["20 A layout picks, never hides"] --> p24["24 What no template bends"]
    p21["21 The key is the word"]
    p22["22 The schema teaches"]
    p23["23 A specialist can bring its own template"] --> p24
  end
  p25 --> p22
  Report --> Decide --> Show
  Configure -. "chooses among" .-> Show
  F["Foundation: 1 One language · 2 Facts over claims · 3 One owner per fact"] -. "holds everywhere" .-> Report
```

---

## Foundation

### 1. One language, every surface

**Problem.** The same idea has gone by several names in the schema, the code, the drawn text, the toml and the glossary, and each surface has grown its own words. The statuses alone have ten spellings across ten places; a reader has to learn each surface separately and still cannot trust that two screens mean the same.

**Forces.** A surface has real limits (Discord's embed sizes, Slack's blocks, a thread title's length) that shape how a word is drawn. People who read a phone want short words; the agent wants words that say what to send. A new word costs every reader something.

**Therefore.** Every concept has one word. That word is the schema key, the code name, the drawn label, the toml key and the glossary entry, spelled the same. A surface is a configuration (which modules, in what order, how drawn); it never renames. A concept a surface cannot draw is left out, never given a second word.

**Links.** ↓ none: it is the ground. ↑ every other pattern.

**Shows as.** *Schema:* `holder`, `next`, `needs_you`, `overview.items`. *Code:* one definition per word, imported. *Drawn:* 🫵 On you · `🤖 On me (<agent name>)` · 🤼 On others (the operator's own words, with the agent's name in the second). *Toml:* `[home.<surface>]`, `home_layout`. *Glossary:* Progress, Item, Holder, Turn, Need, Layout, Home board.

**Built.** Partly built. The item, holder, layout and board words are one word in every register (`shared/home-board.ts:358`, `shared/home-layout.ts:14`, the glossary rows). The status words are not: `HOME_STATUSES` (`shared/home-board.ts:13`), the live state in `engines/claude-status.ts:17`, the button table `BUTTONS` (`infra/home-status.ts`), the list serializers (`app/bridge-dispatch.ts:584`, `app/cli-handler.ts:166`) and the classic Slack tab (the older Home tab, drawn until `[home.slack]` is set, which does not use the language) each spell them their own way. See 10.

### 2. Facts over claims

**Problem.** A session says "I'm working on X, next is Y" and goes quiet, or dies, or is answered, and the board keeps saying it. The operator reads a confident line that was true an hour ago.

**Forces.** A session knows what it is doing and hydra does not; hydra knows what is observably true (its tmux state, its open questions, its PRs, when it last acted) and the session may not. Hydra cannot override a session about its own plan. A claim is cheap to make and costs nothing to leave behind.

**Therefore.** What hydra holds outranks what a session said. A claim is drawn only while it is current, and says how old it is when it is not. Hydra decides the turn, the status and the wait from its facts; the session's word fills only what no fact decides (its plan, its next step, its items).

**Links.** ↓ none (but 1). ↑ 7, 9, 13, 14, 19.

**Shows as.** *Schema:* a claim carries the time hydra received it (`SessionProgress.at`, `sessions/registry.ts:33`). *Code:* the effective turn (9), the status probe (10), freshness (13). *Drawn:* a stale claim is dimmed and aged, never shown as live. *Toml:* none; no setting makes a stale claim current. *Glossary:* Turn.

**Built.** Partly built. The turn already lets facts beat the claim (`effectiveTurn`, `infra/home-status.ts:128`). A claim's age is drawn only for a working session (`app/dashboard.ts:187-188,234`); an idle session's claim is shown as current for as long as it stays idle.

### 3. One owner per fact

**Problem.** The same fact is decided in two places (the check mark for a PR in two files, the status in two serializers) and the two drift. A reader sees "failed" on one surface and "running" on another.

**Forces.** Surfaces need the fact in their own format, so copies are tempting. A shared function has to live somewhere every surface can import without a cycle.

**Therefore.** Each fact is decided once, by one function in one file, and every reader imports it. A surface turns the decided value into its own format and decides nothing. The rule the project already keeps for constants (`shared/constants.ts`) holds for derived facts: build the value where it is made, never re-derive it at a reader.

**Links.** ↓ none (but 1). ↑ 9, 10, 11, 16.

**Shows as.** *Schema:* a field is written by one party. *Code:* `homeStatus`, `effectiveTurn`, `inTrouble`, `ciMark` each have one home. *Drawn:* the same fact reads the same on every surface. *Toml:* a key is read in one loader (`config/load-home.ts`). *Glossary:* one row per word.

**Built.** Partly built. Status, turn and trouble each have one decider (`infra/home-status.ts:171`, `:128`; `shared/home-board.ts:21`). `ciMark` has two copies (`shared/home-board.ts:635`, `shared/home-board-classic.ts:62`), and the list of sessions is serialized twice (`app/bridge-dispatch.ts:584-607`, `app/cli-handler.ts:166-192`).

---

## Report: the session

### 4. The turn

**Problem.** A board that groups by "status" answers "what is it doing", and the operator's question is "do I have to do something". A session paused for the operator's answer showed as *Blocked*, the word for a process that cannot go on.

**Forces.** A session knows whose move its next step is. It can be the operator's, its own, or another named party's. There are only these three, and the operator reads them as their own words: on you, on me, on others. "Me" is the session speaking; on a view that spans sessions the 🤖 group is each session's own move.

**Therefore.** Every report says whose move is next: `you` (the operator), `me` (this session), or `{ external: "<who>" }`. A session says it as `holder` with the step it waits on as `next` (and `next_url` where the step is done). A turn of `you` is one need (5) unless the session lists several.

**Links.** ↓ 6. ↑ 9, 14.

**Shows as.** *Schema:* `progress.holder`, `progress.next`, `progress.next_url`. *Code:* `OverviewHolder` (`shared/home-board.ts:352`) and `parseProgress` (`app/progress.ts:96`). *Drawn:* 🫵 / 🤖 / 🤼 and the move after the name. *Toml:* none; a session cannot group by anything else. *Glossary:* Holder, Turn.

**Built.** Built today: the turn (`app/progress.ts:96-110`, `shared/home-board.ts:395`), and on Discord the title `🤖 On me (<agent name>)` (`holderTitle`). The operator's word: on a board of every session 🤖 is each session's own move, which the operator reads as "on hydra", so the group names the agent and "me" is never read as the operator. Decided.

**Not yet true.** An `external` holder that names the operator (`you`, `operator`, their name) is accepted (`holderOf`, `app/progress.ts:38`): it draws under On others, or as On you on a row.

**To build.** Refuse that holder at parse; a specialist with its own app shows that app's name; the Slack gateway names its bot.

### 5. A need is a question to you

**Problem.** A need is closed by any message from the operator, including one that answers a different thing, so a need can vanish unanswered, or stay long after it was answered in a thread hydra did not read as an answer.

**Forces.** The operator answers in a thread, by a button, or by a reaction. A session may carry several needs. Hydra cannot always know that a message answers a given need.

**Therefore.** A need is one ask of the operator, with its own key. It closes on the answer to that ask (a button, a decision answered, a reply the session marks as its answer), never on any message. A session that is told something else keeps the need open. The same rule holds on every surface.

**Links.** ↓ 6. ↑ 14.

**Shows as.** *Schema:* `needs_you[]` lines, or an item held by `you`. *Code:* `openNeed`, `answeredAt` (`infra/home-status.ts:81`). *Drawn:* a line under 🫵 On you, with its age past a day. *Toml:* none. *Glossary:* Need.

**Built.** Partly built. A need closes when the operator writes to the session at all (`answeredAt`, `infra/home-status.ts:81`; `openLines`), on both surfaces; an item held by `you` stays while it is still sent (`openNeed`, `infra/home-status.ts:160-161`). A close on its own answer does not exist.

### 6. Items for what you carry

**Problem.** A session carries several things, a PR, an incident, a review, and says them as one line of prose that cannot be counted, ordered, aged or linked.

**Forces.** A line must fit a phone. The operator needs the name of a thing, where it stands, the next act and whose it is, and needs to open it. The agent should write as little as possible.

**Therefore.** One shape for each thing a session carries: `key` (what names it; links to `url`), `name` (two to four words), `label` (where it stands, up to 40 characters), `move` (the next act, verb first; linked when `move_url` names where it is done), `holder` (4), `since`, `links`, and `builder` (a child session carrying it). A session that states none gets its needs written as items held by `you` and its work as one item held by `me`.

**Links.** ↓ none (but 1). ↑ 4, 5, 16, 17, 23, 25.

**Shows as.** *Schema:* `progress.overview.items[]`. *Code:* `OverviewItem`, `itemsOf` (`shared/home-board.ts`). *Drawn:* `name · label · move` with the holder's emoji. *Toml:* none. *Glossary:* Item.

**Built.** Built today for the Home board (`shared/home-board.ts:358`; the contract in [home-board-language.md](home-board-language.md#the-item)). The Slack classic tab does not use items (`app/home-classic.ts:135`).

### 25. A need reads as an act

**Problem.** An item held by `you` was written for the agent that wrote it: "Your yes on the 4 names + 2 picks; review the builder's PR". The operator cannot tell what to do, in what order, or where, and the board draws whatever it was sent.

**Forces.** One line on a phone. The agent knows the work and not who will read it, so a line can lean on things only it remembers ("I", "if she says yes"). A refusal would lose the need; a silent draw loses the reader.

**Therefore.** A need is drawn as **name** · [act](link): the name is two to four words, the act is the move (verb first, one ask) and is itself the link to where it is done, so the tap is the action. The key follows, last, as a link to the item's page (a named item only; links the session adds sit between the two). An item with no name draws its key in the name's place and the act links to the item's page when it has no `move_url`. The schema text teaches the shape (22); the result of the report warns where a need reads badly and still takes it; the Discord board draws only that shape (an item with no name draws its key in the name's place; a move with no `move_url` is plain text on a named item and links to the item's page on an unnamed one). Slack keeps its old shape until step 4. The check warns only on clear cases (a wait, a possessive, two asks, no link, no name): a missed warning costs less than a false one that teaches agents to ignore them.

**Links.** ↓ 6, 22. ↑ none.

**Shows as.** *Schema:* `overview.items[]` `name`, `move`, `move_url` descriptions. *Code:* `readNotes` (`shared/overview-reads.ts`), run by `parseOverview`. *Drawn:* `**Name** · [act](move_url) · … · [KEY](url)`. *Toml:* none. *Glossary:* Item.

**Built.** Built with this pattern: the schema text, the warnings in the result and the one drawn shape, on Discord (Slack keeps its old shape until step 4).

### 7. A claim expires

**Problem.** What a session stated stays on the board until it states something else. A session that finished, crashed or was forgotten leaves its last words standing as if they were today's. And a session cannot tell what a report replaces: does a report that leaves something out clear it, or keep it?

**Forces.** A session may be quiet for good reason (a long build). Expiring too fast erases a true claim; never expiring shows a false one. A turn is one fact that is true or not; items are many, and a report usually touches some. The tool's text is what an agent reads, so the rule has to be where the agent is taught, not only in this doc.

**Therefore.** Two verbs, one rule each. **The turn is PUT**: each report replaces `holder`, `next` and `needs_you` whole. **The items are PATCH**: an item a report leaves out keeps its last statement; an item is changed by sending it and removed by saying so. Then hydra's facts expire both: a claim lapses when the session ended, when it went idle past a quiet time (a session may set a shorter one), or when the holder the claim names has answered. "Until the next report only" is refused, because a silent session's claim would then last forever. A lapsed claim leaves the live parts of the board and the session's row keeps the age of its last word. The reply tool's schema text says the two verbs in its own words, so a correct report is the easy one.

**Links.** ↓ 2, 13. ↑ 22.

**Shows as.** *Schema:* `holder`, `next`, `needs_you` replace; `overview.items` merge by `key`, with a way to remove one; an optional quiet time, shorter than hydra's default. *Code:* `parseProgress` (`app/progress.ts:96`) decides each, and one reader treats a lapsed claim as absent. *Drawn:* the age of the last word. *Toml:* none. *Glossary:* Progress, Item.

**Built.** Partly built. Already built: the turn is replaced on each report, an overview left out keeps the last one, and a need ends when the operator writes to the session at all, as in 5 (`app/progress.ts:96-110`, `infra/home-status.ts:81`). To build, as step 3 of the build order below: merging items by `key` and removing one item (today an `overview` object replaces every item), the quiet time, a lapsed claim leaving the live parts, and drawing a claim's age (`overview.at` is not drawn). The operator approved the rule ("as long as the system is crystal clear and ergonomic and inclines correct usage"): the reply tool's schema text says the two verbs, as part of that change.

### 8. Children report by turn

**Problem.** A parent that tells the board what its builders are doing copies their state, and the copy is wrong the moment a builder moves.

**Forces.** A parent knows which child carries which item; the child knows its own state. The board should show each child once, on the item it works.

**Therefore.** A parent names its builders (`builder` on an item) and never copies their state. A builder's turn is read live from the builder and drawn on the item. A child no item names folds into one line on its parent's row; a child's trouble still counts where the operator looks.

**Links.** ↓ 9. ↑ 18.

**Shows as.** *Schema:* `item.builder`. *Code:* `itemsOf` takes the builder's `BuilderTurn` (`shared/home-board.ts:112`). *Drawn:* the builder's emoji and name on its item; `+2 other builders` for the rest. *Toml:* none. *Glossary:* Item.

**Built.** Built today (`shared/home-board.ts:112,135`; [roll-up](home-board-language.md#roll-up)).

---

## Decide: hydra

### 9. The effective turn

**Problem.** A session declares "my turn" while a dialog waits for the operator, or declares "your turn" long after the operator answered. The declared turn and the real one differ.

**Forces.** Some facts are certain (a login prompt is open) and some are only likely (the operator wrote and the session has not replied). The session's own word still decides when no fact does.

**Therefore.** One function says whose move it is now. In order: the session's status holds it on the operator (a dialog, a login, a limit, a plan, a resume prompt, **a permission or waiting prompt**), so the turn is `you` and its move is the fix (the status is the fact; the turn is derived from it); it owes the operator a reply, so the turn is `me`; it asked a session that has not answered, so the turn is that session's; otherwise its own word. Each fact ends on its own when it stops being true, because the function reads again each time and stores nothing.

**Links.** ↓ 2, 3, 4, 10, 12. ↑ 8, 14.

**Shows as.** *Schema:* read-only; a session never sends it. *Code:* `effectiveTurn` and `TurnFacts` (`infra/home-status.ts:128`). *Drawn:* the holder emoji and the move. *Toml:* none. *Glossary:* Turn.

**Built.** Partly built. The function exists and orders its facts as above (`infra/home-status.ts:128-139`). A session that waits on a permission prompt is read as *blocked*, which is not an operator status (`infra/home-status.ts:98`, `:175`; `engines/claude-status.ts:17`), so its turn stays the session's and not the operator's. Every Claude `waiting` is read this way, and `waitingFor` is free text (`engines/claude-status.ts:25-27`), so hydra cannot tell a wait on the operator from any other.

### 10. One status vocabulary

**Problem.** Ten places spell the statuses, and **Blocked** is drawn on a session that is only waiting for the operator, which says the opposite of what it is.

**Forces.** A status is a fact hydra can see about the screen (running, idle, ended, a login, a limit, a plan, a dialog); a turn is whose move it is. The two are different questions that one word was made to answer.

**Therefore.** A small closed set of statuses, the same words everywhere. A status says only what hydra observes about the session. A status, a turn and trouble are three questions about one screen, each answered once. **Waiting on you is a turn (9), not a status**: a session paused for the operator is *on you*. The operator statuses (`OPERATOR_STATUSES`, `infra/home-status.ts:98`: `login_required`, `usage_limit`, `plan_mode`, `resume_prompt`, `unknown_dialog`) stay statuses: each is a fact about the screen, and 9 derives the turn from it (the turn is `you`, the fix its move). A status word is drawn only when the session is in trouble (11).

**Links.** ↓ 3, 11. ↑ 9, 15.

**Shows as.** *Schema:* `HOME_STATUSES` (`shared/home-board.ts:13`). *Code:* `homeStatus` (`infra/home-status.ts:171`). *Drawn:* a word beside the name only for trouble. *Toml:* none. *Glossary:* Status.

**Built.** To build, in steps 2 and 5 of the build order. One list exists (`shared/home-board.ts:13-18`) and `homeStatus` decides from it, but the list still holds `needs_you` and `blocked`, and `homeStatus` returns *Blocked* before *Needs you* (`infra/home-status.ts:175-176`). A session paused on a permission or waiting prompt is therefore drawn *Blocked*, with its turn the session's; that, and *Blocked* leaving the list, is step 2 of the build order. Step 5 is the rest: the live state (`engines/claude-status.ts:17`), the button table (`infra/home-status.ts:18`), the two list serializers (`app/bridge-dispatch.ts:584`, `app/cli-handler.ts:166`) and the classic Slack tab each carry their own spelling, and a thread's title never carries a status.

### 11. Trouble is a fact

**Problem.** A session in trouble (ended, a login, a limit, a plan, a dialog) is easy to lose among rows that look alike, and a layout or a cut can push it off the page.

**Forces.** Not every state is worth a word. Showing every status buries the one that matters.

**Therefore.** Only something hydra holds is trouble: the session has ended or disconnected, or its status is one of the operator statuses (`OPERATOR_STATUSES`: `login_required`, `usage_limit`, `plan_mode`, `resume_prompt`, `unknown_dialog`). Trouble is always shown and never cut by a limit or a layout, and it is counted once: in the group of whoever holds it (On you for every operator status), else on its row.

**Links.** ↓ 3. ↑ 10, 20, 24.

**Shows as.** *Schema:* none; derived. *Code:* `inTrouble` (`shared/home-board.ts:21`). *Drawn:* the status word beside the name, only here. *Toml:* a layout that would hide it is refused (20). *Glossary:* Status.

**Built.** Partly built. Trouble is always shown and a layout that would hide it is refused (`shared/home-board.ts:21,305`; `shared/home-layout.ts:47`). What is left: `inTrouble` is every status but Working and Idle, so it counts *Needs you* and *Blocked*, which under 10 are turns and not trouble. It narrows to what hydra holds (ended or disconnected, a login, a limit, a plan, a dialog) at step 2 of the build order. The classic Slack tab draws every status unfiltered (`app/home-classic.ts:135`).

**Built (the end).** A history entry records how it ended (`endedAs`, written with `endedAt` by every close: a kill passes the verb killSession classified it with, `markDead` takes it at every call site and the close of a session found dead at boot writes `died from crash`). An unseen crash is trouble: one On you need under the session, "resume it (it crashed)", linking the thread, until the operator writes in that thread (`endSeen`), any new session starts there, the record is ended on purpose by any route, the platform says the thread is gone (asked at boot and each hour, from the history entries: `app/gone-crashes.ts`; an answer it cannot give keeps the item), or a week passes (`CRASH_EXPIRY_MS`). Crashes any boot close recorded (found dead when the daemon started: `hostDown`) are one item under "N sessions", "resume each from its thread (the host went down)". Every other end, and an entry from before this was recorded, is not trouble (`endIsTrouble`, `sessions/session-end.ts`). A finished result reaches the operator as an item from its parent, not as a Recent row; `/sessions` no longer draws Recent (it stays an opt-in module).

**Not yet true.** The row cap reads statuses only for the first 40 rows on Discord and 60 on the Slack tab (`discord-home.ts:43`, `app/dashboard.ts:436`). A session with no bridge or a stuck dialog a probe already confirmed ranks first (`knownTrouble`), but trouble found only by reading a screen still ranks by activity, so past the cap it is only counted.

### 12. Durable facts

**Problem.** A fact that changes a turn or a wait (the operator was asked, a reply is owed, a session was last asked) lives in memory and is gone on a daemon restart. The board changes its mind after a restart.

**Forces.** Persisting costs a write and a schema; not persisting costs a wrong board once per restart.

**Therefore.** A fact that decides a turn or a wait is written where hydra keeps its other session state and is read back at boot. A restart is not an event the operator can see.

**Links.** ↓ none (but 1). ↑ 9.

**Shows as.** *Schema:* fields on the session record. *Code:* the owner of each fact persists it. *Drawn:* unchanged across a restart. *Toml:* none. *Glossary:* none.

**Built.** To build. The held-since time (`app/turn.ts:13`), the asked-sessions table (`sessions/asks.ts:14`) and the reply guard (`app/reply-guard.ts`) are in memory only.

### 13. Freshness from activity

**Problem.** "Last active" ignores deliveries, PR-watch events and work in the session's own shell, so a session that is busy reads as idle and one that is idle reads as active.

**Forces.** Counting everything also counts noise (a delivery nobody read). The operator wants "has it moved".

**Therefore.** Last active counts every act of the session: its replies, tool calls and streamed output, deliveries it takes up, and its shell work. A claim's age (7) and an idle flag are read from it.

**Links.** ↓ 2. ↑ 7.

**Shows as.** *Schema:* `lastActive` on the session record. *Code:* one writer per kind of act. *Drawn:* the age on the row. *Toml:* none. *Glossary:* none.

**Built.** Partly built. Last active is the chat message routed in, a call to hydra's tools, or a Codex stream; a delivery by `hydra deliver`, the Slack connector or a PR watch does not count, nor shell or file work (`shared/home-board.ts:330`).

---

## Show: the surface

### 14. Needs lead

**Problem.** What waits on the operator is one group among several, so it is read after things that need nothing.

**Forces.** The operator opens the board to answer, and a phone shows only the top. Every other group is context.

**Therefore.** What waits on you comes first and alone, ahead of every other group, ordered oldest first. It carries each need's age past a day. It is the first module of every layout, a specialist's `home_layout` included.

**Links.** ↓ 2, 4, 5, 9. ↑ 15, 20, 24, 26.

**Shows as.** *Schema:* holder `you`. *Code:* `overviewGroups` (`shared/home-board.ts:395`). *Drawn:* **🫵 On you**. *Toml:* a layout that drops `on_you` or puts it later is refused. *Glossary:* Holder.

**Built.** Built (`shared/home-board.ts:389-403`, `shared/home-layout.ts`): `layoutProblem` refuses `on_you` anywhere but first, a specialist's `home_layout` included, and two sessions with the same key are two items in On you, keyed by session plus key as `heldOf` does (a parent's item that names a builder is the one for that builder's own).

**Not yet true.** A status need's age under-reports after a restart (`heldSince`, see 12).

### 26. A need has a handle

**Problem.** The operator answers an item by finding its session's thread, opening it and writing there. With five items that is five searches, and a phone shows none of the threads.

**Forces.** An item is short-lived and has no name the operator would type. A number that moved would answer the wrong item, and a number given again after an item closed would answer a new item with an old reply. A session's own thread already belongs to that session, live or dead: a handle must not take a message from it.

**Therefore.** Every item on On you has a handle, `Y3`, given the first time hydra draws it and kept until the item leaves. It is stored, never renumbered and never given to another item, so a closed item keeps its number (for a week, then it is dropped and its number still is not given again) and the same item raised again has it back. A ledger that cannot be read, or cannot be written, gives no handle at all and is left as it is; it never restarts at 1, and a number is never given that was not stored. The board draws the handle before the line. `Y3 <words>` (a capital Y, a space, then words), written by the operator where no session owns the conversation (their main thread, the top level of a channel, a DM), reaches that item's session as the operator's words, by the route a message written in that session's thread takes (in that thread's own parent channel), naming the item it answers; the words follow the `[Y3: act]` line on their own line. In a thread a session has ever held (live, dead or killed), a specialist's, or a chat a session hears, the message goes where it always went, whatever it says. A guest's need and a message with an attachment take nothing either (a guest shares its host's thread, so a reply there would reach the host). A handle that is unknown, closed, muted, whose session is gone or whose thread is in a place the daemon does not act in takes nothing: the message goes where it would have gone, with a one-line note. From five items on, On you groups them by what the operator does with each (Decide, Merge, Do, Answer), oldest first inside each group.

**Links.** ↓ 5, 14, 25. ↑ 27.

**Shows as.** *Code:* `needRecord` (`infra/need-state.ts`), `stampNeeds` and `takeNeedReply` (`app/need-handles.ts`, called from the router's last step), `needKind` and `needGroups` (`shared/home-board.ts`). *Drawn:* **Y3** before the line, and a heading per group.

**Built.** Built on Discord, where the gateway draws needs (`HomeDrawing.needs`). The Slack tab draws none and so is never given one; it follows in its own change. An item is the one its board identity names (a keyed item by its session and key, a card by its id, a line by its session and words), so a line whose words change is a new item with a new handle.

**Not yet true.** An item whose session ends keeps its handle but nothing can be delivered to it (a note says to resume the thread).

### 27. Every need has one post

**Problem.** The board says the act in a line. The reason, what the session has ready and what it will do if told nothing more are in the session's last reply, and a reply is not where the operator looks.

**Forces.** One more message per change of mind buries the thread, and a post that is not closed leaves a request that was answered looking open. A status that flickers must neither post nor strike. A post the operator deletes must not be remade for ever.

**Therefore.** Each item on On you has one canonical post in its session's thread, drawn by hydra from the item's fields: the act as a link first, then `context` (up to 3 short facts), then `have`, `default` and links. It is made once the item has been seen on two checks running, edited in place when the words change, struck through and ticked once the item has been off On you for two checks running, and the board's act links to it. A post is fitted to the platform's message limit (the context is cut first, then `have`, then the links, and the post says so). A post that was deleted is made again once; a post that is deleted again, cannot be remade or cannot be edited is given up, and the board's act then links the item's own link. A choice between options is a decision card, and the item links the card, with no second post.

**Links.** ↓ 26, 25, 5. ↑ none.

**Shows as.** *Schema:* optional item fields `context`, `have` and `default` (cut to their bounds, and the result says so). `default` is what the session does if the operator says nothing more; it is not a decision's `pick`, which names the recommended option. *Code:* `syncNeeds` and `startNeedSync` (`app/need-handles.ts`), `NeedDrawing` (`gateways/gateway.ts`). *Drawn:* the post, and the act as its link.

**Built.** Built on Discord. A session that ended, or a board's own line (a host that went down), has no thread and gets no post; its item has a handle and its link.

**Not yet true.** A session that ended has its thread archived, and Discord refuses an edit there, so its need post is left as it was when the need closes. A live session's thread that archived while its need stood gets the post made again once if the words change. A guest's need post says no way to answer (a guest shares its host's thread: "here" would reach the host, and a handle is not taken). The check runs once a minute, so a need that appears and is answered within two minutes gets no post, and a post is struck up to two minutes after its item leaves.

### 15. One glance

**Problem.** The board arrives as three cards, a headline that repeats the counts, and a status word on every row, so the operator reads three screens to see what one would say.

**Forces.** Discord has limits (4096 characters in a description, 6000 in a message, 10 embeds a message); Slack has its own. A long board does not fit one view.

**Therefore.** One view, read top to bottom in seconds. It splits only at a module boundary, and only when the medium forces it; a module that cannot fit the rest of a view starts the next one. The view carries no line that repeats what the groups already say. One command answers one question: `/action_items` what waits on whom, `/sessions` who is running; each is a layout of the modules (20).

**Links.** ↓ 10, 14, 16. ↑ none.

**Shows as.** *Schema:* none. *Code:* the surface's fit (`HomeDrawing.fits`, `onYouFits` (`gateways/discord-home.ts:165`)). *Drawn:* one card, `## ` headings per module. *Toml:* `[home.<surface>] layout`. *Glossary:* Layout, Home board.

**Built.** Built on Discord: one card, packed at module boundaries (`gateways/discord-home.ts`), with no headline count. Not built on the Slack Home tab, which keeps its headline. `/sessions` is a plain list today; as a layout of the modules it is its own change (#1239). The Slack Home tab's headline is `🫵 N on you`; every surface says `🫵 On you · N`, so Slack follows at step 4.

### 16. Derived once, drawn once

**Problem.** The same PR, the same count or the same item appears in two places on one view, and the operator reads it twice.

**Forces.** A fact belongs to several modules (a PR is a link and an item's mark). Repeating is the easy way to make each module self-contained.

**Therefore.** A count, item or PR appears in one place on a view. A fact that belongs to an item rides on that item (a PR's check mark is on its link). The parts that remain, with none above to be "other than", say nothing of it.

**Links.** ↓ 3, 6. ↑ 15.

**Shows as.** *Schema:* `links` on the item. *Code:* `ciMark` once. *Drawn:* `PRs:` only for the PRs no item holds. *Toml:* none. *Glossary:* Item.

**Built.** Partly built. The item carries its links and their marks; the Discord headline no longer restates counts (the Slack tab's still does), and `ciMark` has two copies (3).

### 17. Every mark explains itself

**Problem.** ✓, ✗, ⏳, ⚠ and a chip of emoji and a name are drawn without a word for what they say, and a name is text, not a door.

**Forces.** A symbol is short and a phone is small; a legend costs a line.

**Therefore.** Every symbol is labelled, or obvious; a legend line names the ones drawn and only those. Every name is a link to the place the operator acts: a session to its thread, a PR to the PR, a move to where it is done.

**Links.** ↓ 6. ↑ none.

**Shows as.** *Schema:* `url`, `move_url`, `next_url`. *Code:* `ciMark`, `waitMark` (`shared/home-board.ts:85`). *Drawn:* `✓ checks passed · ✗ checks failed · ⏳ checks running`. *Toml:* none. *Glossary:* Item.

**Built.** Partly built. Names and moves link (`shared/home-board.ts:358`); on Discord the check marks carry a legend of the marks drawn (`discord-home.ts:229`); the Slack tab has none.

### 18. The tree is authority

**Problem.** A session is drawn under the one that named it, not the one that spawned it, or twice, or as a row of its own and a chip.

**Forces.** A session can be disowned, handed off or forked; authority and naming can disagree.

**Therefore.** A session is drawn only under its real parent (the one authority runs through). A name an item holds that is not a descendant is a chip and never a roll-up.

**Links.** ↓ 8. ↑ none.

**Shows as.** *Schema:* the record's `parentId`. *Code:* the nesting of the board (`shared/home-board.ts:52`). *Drawn:* the tree module, nested where the surface nests. *Toml:* `[home.<surface>] tree_root`. *Glossary:* Disown.

**Built.** Built today (`shared/home-tree.ts`; [edge cases](home-board-language.md#edge-cases-decided)).

### 19. Live, or stamped

**Problem.** A board in a command's reply is a photograph that looks like a window; it is read an hour later as current.

**Forces.** A reply cannot refresh; a Slack Home tab can. A stamp costs a line.

**Therefore.** A view that cannot refresh says when it was taken. A live view refreshes when a fact changes, and its key (the hash of what it shows) excludes time, so it does not republish for nothing.

**Links.** ↓ 2. ↑ none.

**Shows as.** *Schema:* `HomeBoard.at`. *Code:* `boardKey` (`app/dashboard.ts:440`). *Drawn:* a stamp line on a reply; none on a live tab. *Toml:* none. *Glossary:* Home board.

**Built.** Partly built. The key excludes time (`app/dashboard.ts:440`); both surfaces stamp: Discord draws `Updated <t:…>` (`discord-home.ts:198`), the Slack Home tab `Updated {time}` (`slack-home.ts:219`).

---

## Configure: the setter

### 20. A layout picks, never hides

**Problem.** A setter who can choose what a board shows can choose to hide what the operator needs.

**Forces.** Operators differ in what they want on a small screen; some want the tree, some do not.

**Therefore.** A layout chooses and orders modules from a closed list (the three holder groups, the tree, idle, recent), with `on_you` first. It may drop `tree`, `idle` and `recent`, each counted in one line, and root the tree at one session. It can never hide a need, a session in trouble, a wait past a day, or the count of what was cut; each is a load error.

**Links.** ↓ 11, 14, 24. ↑ none.

**Shows as.** *Schema:* none. *Code:* `HomeLayout`, `layoutProblem` (`shared/home-layout.ts:47`). *Drawn:* the modules in order. *Toml:* `[home.discord]`, `[home.slack]`, `layout`, `tree_root`, and a specialist's `home_layout`. *Glossary:* Layout.

**Built.** The layout checks (`shared/home-layout.ts:14-53`, `config/load-home.ts:9-46`). Two frictions: `[home.slack]` is all or nothing, and the loader needs all three groups in `home_layout` (`config/load-home.ts:45-46`).

**Not yet true.** A cap still hides needs: On you lists 10 lines and each held group 5 (`ON_YOU_LINES`, `HELD_LINES`, `listOldest`), and the Slack Home's On you fits one section, so the rest is only counted. The Discord board never cuts On you (`uncut`).

### 21. The key is the word

**Problem.** A config key and a drawn word drift: the toml says `tree_root`, the board says "root", the code says `treeRoot`.

**Forces.** Toml has its own spelling; code has its own.

**Therefore.** A config key is the glossary word for what it holds, only in the register's own casing, and means one thing wherever it appears. A key whose word is not in the glossary is a sign the word is wrong.

**Links.** ↓ none (but 1). ↑ 23.

**Shows as.** *Schema:* snake_case keys. *Code:* camelCase of the same. *Drawn:* the same word. *Toml:* `layout`, `tree_root`, `home_layout`. *Glossary:* one row.

**Built.** Partly built. `layout` and `home_layout` agree; `tree_root` is the one key whose value is a session's name.

### 22. The schema teaches

**Problem.** An agent sends a state the board cannot draw and learns only that it was refused.

**Forces.** The tool text is read by a model, not a person: it must say the shape in few words.

**Therefore.** The report schema's own text tells the agent the shape (what each field is, its bound, an example). A refusal says why and what to send. A tool whose output reaches the operator says that shape in its schema text too.

**Links.** ↓ 7. ↑ 23, 25.

**Shows as.** *Schema:* `PROGRESS_PROPERTIES` descriptions. *Code:* `parseProgress` refusals. *Drawn:* none. *Toml:* none. *Glossary:* Progress.

**Built.** Built today (`shared/tool-definitions.ts:31-41`, `app/progress.ts:106`).

**Not yet true.** Two texts disagree with the parser: `needs_you` says only "Empty when you need nothing", and `holder` says "say it on every reply" while `parseProgress` accepts none (`app/progress.ts:104`).

### 23. A specialist can bring its own template

**Problem.** A specialist whose work has its own kinds of item (an incident, a ticket with stages) has to squeeze them into one shape, and the operator reads them without the words that make them clear.

**Forces.** A template can say what the specialist's items mean; it must not be able to change the guarantees of the language. Most specialists need none.

**Therefore.** Optional. With none, the default applies. A specialist that has one declares what its items are (their kinds, fields, labels and stages) and how its rows and cards read, in its own file named from its toml entry. Hydra decides the drawing; the template declares meaning.

**Links.** ↓ 6, 21, 22, 24. ↑ none.

**Shows as.** *Schema:* a template file's declared kinds and fields. *Code:* one loader that checks it against 24. *Drawn:* by the same patterns on every surface. *Toml:* a key on the specialist's entry naming its template file. *Glossary:* Template (not yet a glossary word: it is added when it is built).

**Built.** To build. A specialist today picks only the order of the three groups (`home_layout`, `config/load-specialists.ts:16`).

### 24. What no template bends

**Problem.** A template with enough freedom can reproduce every failure this language removes.

**Forces.** Expressive inside is useful. Fixed at the edges is what makes the board trustworthy.

**Therefore.** Whatever a template says, these stay as the language says: the turn words, needs first, trouble shown, the age of an old wait, and the count of what was cut. A template also:

- never renames a word of the language;
- never shows an expired claim (7) as live;
- never sets a status hydra did not decide (10), and never names a stage or kind with a status or turn word;
- never assigns a holder: it draws an item's, never decides it;
- never draws outside `fits` and the surface's size budget.

It is checked on every load, not once. A template that says otherwise does not load.

**Links.** ↓ 11, 14. ↑ 20, 23.

**Shows as.** *Schema:* none. *Code:* the same `layoutProblem`-style check, applied to a template. *Drawn:* unchanged by any template. *Toml:* refused at load. *Glossary:* Template (not yet a glossary word: it is added when it is built).

**Built.** To build, with 23. The same guarantees already bind layouts (20).

---

## Where each home-board-language section went

| Section of [home-board-language.md](home-board-language.md) | Absorbed by |
|---|---|
| The picture | 1, 3, 16 |
| The item | 6, 17, 25 |
| The overview | 6, 8 |
| The session's own turn | 4, 5, 7 |
| The effective turn (and An item follows its builder's turn) | 9, 8 |
| How a session states it | 22, 4, 6 |
| How the default board writes every session | 9, 14, 6 |
| Grouping and order | 4, 14 |
| Roll-up | 8, 18, 16 |
| Layouts | 20, 21 |
| What is never hidden | 11, 14, 20, 24 |
| Examples (oncall board, plain worker, all sessions) | 15, 16 |
| Edge cases, decided | 5, 8, 16, 18 |
| What changes in today's renders | 10, 14, 15, 16, 17 |
| Words | 1, 21 |
| Slack's Home tab | 1, 19, 20 |

## Order of building

Each is its own change, smallest first, citing its patterns. The numbers are the order.

Done on Discord: one card, a status word only in trouble, no repeated count, labelled marks, On me naming the agent (15, 16, 17, 4). Needs named by a handle, grouped by what the operator does and said whole in one post each (26, 27).

1. No need hidden: On you never cut on Discord (#1239, built), `on_you` first in a layout, trouble that is known without a probe ranked before the row cap, the same key from two sessions kept as two items, and `fitOverview` cut until it fits, except where only the builders' line is left, which can still be over (14, 20, 11); the row cap limits the rows read and drawn, never which needs exist: every session whose turn is the operator's (its progress waits on them, or a confirmed dialog holds it) is read past it. Built; Slack's own cap on On you is step 4. `/sessions` also drops Recent (11).
2. "Needs you" only from the turn: hydra's own call for attention becomes a fact of the turn, `disconnected` gets a turn, an unread status is never "no need", and when `needs_you[]` and `holder` disagree one wins (the lines, as today); an `external` holder naming the operator is refused (9, 10, 11, 4).
3. A need closes on its answer; a claim lapses; the items merge by key; the schema text teaches the three (5, 7, 13, 22).
4. The Slack tab under the same rules, with the headline `🫵 On you · N`: its cap, its statuses and its need expiry, or retire the classic tab as the default (1, 11, 15, 19, 20).
5. Turn facts survive a restart, `heldSince` included; one status vocabulary across surfaces (12, 10).
6. An optional specialist template, with the guarantees of 24 (23, 24).
