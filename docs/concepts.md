# Concepts

The words hydra uses, and how the pieces connect.

## Words that mean more than one thing

Read these first: each word below is used in more than one sense across the docs.

| Word | Meanings |
|---|---|
| main, byte | **main** is the operator's own session: it hears your DMs and the channel messages that no session's thread or bind takes. **byte** is the same session as a process: `hydra up` starts it, and its log is `~/hydra-<platform>-byte.log`. |
| listen | 1. `listen` on a place or `[gateways.*]` in hydra.toml: a session thread started there hears untagged messages ([ACCESS.md](../ACCESS.md)). 2. The `listen` / `unlisten` chat command: the same switch for one thread ([commands.md](commands.md)). 3. "I'll listen to them" in the stranger prompt: that person may speak in that thread. 4. In the Slack connector: which app receives a channel's events, and a session that binds a conversation "listens to" it ([slack-connector.md](slack-connector.md)). |
| bind | 1. `bind_session`: a session (or main, for any live session) also hears another thread or channel from its own thread, and main stops getting its messages. 2. A Slack connector conversation is bound to a session: by its first message's rule, by the router, by a session calling `bind_conversation`, or by `hydra conversations bind`. 3. `hydra deliver --bind` binds the conversation it posts into. |
| hear, deliver | **Hear**: a Slack app receives a message. **Deliver**: hydra passes it to a session. A message can be heard and not delivered ("hearing is not delivering"). |
| place | A channel, DM or repository (`slack:#ops`), and its `[places."…"]` table in hydra.toml. Not the "credential places" (`~/.ssh`, `~/.aws`) a write-confined specialist may not read. |
| app | A Slack app: the gateway's own, or a connector app in `[slack.apps.*]`. In `[people]`, "another app" is a bot whose messages hydra hears like a person's. |
| job | The old name for a schedule (`jobs.toml`). In specialists.md, also a specialist's standing role. |
| pick, choice | **pick**: the session's guess at the operator's choice (`pick`; its green button on the card). **choice**: what the operator chose (`answer_decision`'s `choice`; "You chose …" on the card). |

## Core abstractions

The names that carry the design each answer one question.

| Name | Question | Sentence |
|---|---|---|
| Gateway | How does the operator talk to hydra? | A chat platform (Discord or Slack) that carries the operator's messages and commands. One identity: its bot. |
| App | Who hears, who speaks? | A Slack app. Its bot hears where it is a member and is the only one that speaks. The operator's token, if given, hears every channel, DM and group DM the operator is in and never speaks; nothing it hears is delivered unless a place names it. A value that names one says its kind: `app:sales`. |
| App › router | Where does a tag go that nothing else takes? | `router = "main"` or `"specialist:<name>"` on a Slack app: a tag of the app in a channel thread that no binding and no rule takes goes to it, third in order. A specialist so named, the router, hears whoever its own `reachable_by` lets in, may bind the thread to another session, and is never restricted or write-confined. |
| Connector | Where does what arrives from outside come from? | A source of inbounds: Slack, GitHub, a clock. |
| Inbound | What arrived? | One thing that arrived, as routing sees it: who sent it, where, why it counts. |
| Place | Where did it happen? | A channel, a DM or a repository, named `slack:#ops`, `github:owner/repo`. |
| Person, roles | Who sent it? | A name from `[people]`, and the roles it holds. Written with their kind: `person:alice`, `role:finance`. |
| Conversation | Which exchange? | An app, a channel and a thread; what a binding attaches to. Named `slack:[<app>:]<channel>[:<thread ts>]`. A schedule's run to a per-conversation specialist is one exchange too, named `clock:<run key>`; it has no thread to bind. Not a target: `hydra deliver --to` a conversation in a thread is the operator's keyed post into it (`--bind` then binds it). |
| Held post | What will be said later? | One keyed post into a Slack thread that Slack holds for its time (`hydra deliver --at`), so it posts while this Mac sleeps or hydra is down. Its key is taken when it is held (`connectors/slack/held.ts`); after its time a catch-up pass marks it posted, posts it once late if Slack did not, or lets it expire past `--not-after`; a cancelled one hydra never posts. Listed with `hydra deliver --held`, taken back with `--cancel`; each stays listed 7 days once settled. |
| Trigger | Why does it count? | The reason an inbound is heard: addressed (a tag or a DM), `messages = "all"`, or bound. |
| Reaction | A person's emoji on a message. | Heard only where the place says `reactions = "bot-messages"` or `"all"` (default `"off"`): then it is delivered, once, to the session that owns the conversation it is in, from a person the rules admit as for a message. |
| Rule | Which inbound goes to which target? | `place`, `person`, then `target`; the first match wins. |
| Target | Who receives it? | main (the operator's harness), a specialist, a session's thread, a conversation's own session, or a new session started from a recipe. A target value says its kind: `main`, `specialist:<name>`, `thread:<id>`. |
| Conversation's own session | Whose session is this? | A per-conversation specialist's session for one conversation. Its record holds whose it is (`conversation`: the specialist and the conversation's id), so its name is free: `<specialist>_<conversation>` by default, a schedule's `session_name` (`review-w49`) for a run. Counted against `max_sessions`, found again by the next message, and kept through every revive and handoff by that record; a record from before it was kept is read from its `<specialist>_` name. |
| Specialist | Who answers a place? | A named session that hydra refills when it ends. Reached by places, rules, schedules and deliveries. |
| Restricted specialist | What may it know? | A specialist that may know only what its audience can already see (`restricted = true`). A property of a specialist, not a kind of target, and never also write-confined. Its listed servers run under a sandbox proven only on the macOS versions hydra names: on any other, a restricted specialist that lists servers is refused at launch unless `[restricted] allow_unproven_macos = true`. |
| Write-confined specialist | Where may it write? | A specialist on the operator's account and tools whose Bash and Edit/Write writes are confined to its `workdir` (`can_only_write_to = "workdir"`; absent: writes anywhere). Claude Code's tools and shell are also denied the operator's credential places (below). The network, the browser's and MCP servers' own reads and writes, and anything not on that list stay open. A property of a specialist, like restricted, and never both: `Specialist` is restricted, write-confined or neither, and a hydra.toml table that sets both `restricted = true` and `can_only_write_to` does not load. |
| `cannot_read` | What more may it not read? | Paths added to the credential places a write-confined specialist's Claude Code tools and shell are always denied (`~/.ssh`, `~/.aws`, `~/.config/gh`, the keychain, browser profiles, hydra's state folder, other specialists' workdirs). Valid only with `can_only_write_to`; it extends, never replaces, the built-in places. Binds Claude Code's tools and shell, not the browser or MCP servers. |
| `handoff_at_pct` | At what context is its idle session replaced? | A specialist's context percent (1–99): an idle session of it at that line is replaced as its `handoff_protocol` says, whatever the environment says. Read on each health poll, so an edit reaches running sessions; not part of the launch policy, so a change never counts as drift. Its old name, `handoff_at`, fails to load and names the new one. On a restricted or write-confined specialist only with `kill_and_respawn`: their sessions have no handoff tool to write a letter with. |
| `handoff_protocol` | What replaces its session there? | `letter` (the default): the session writes a letter and a successor starts from it. `kill_and_respawn`: hydra ends the session and starts a fresh one in the same thread from the kickoff, with no letter, and no revive (a refill, `resume`, `respawn`, boot recovery) ever resumes or forks the old conversation. The `handoff` command follows it too. |
| Address | Who or where, on which platform? | `platform:thing`, like `slack:U0ALICE` or `slack:#ops`. A Person holds addresses; a Place is one. |
| Pin | Which apps deliver to it? | A specialist's list of Slack apps (`pinned_to`). Only those apps deliver to it, and it takes nothing from the others. |
| Operator | Whose hydra is it? | The Person (`operator = "…"`) whose DMs reach main and who reaches every specialist. |
| Operator quote | Did the operator write what this session passes on? | A session links an operator message in its own thread when it sends to another session. Hydra reads that message, checks an operator wrote it, and adds its exact words, the author's id and the time to the delivered message (`operator_quote`, `operator_id`, `operator_quote_at`). The recipient acts on those words as the operator's. The sender's own text carries no operator authority. Only a Claude, unrestricted recipient gets it, and not on a private send. |
| Event | What did hydra decide? | One line the daemon appends to `<state dir>/events/<day>.jsonl` when a message is delivered (or a tag is stopped), or a conversation is bound, moved or let go, by someone or by hydra itself with a reason: ids, names and a bind's reason, never message text. Slack routing only for now. Read with `hydra events` (`--kind`, `--since`, `--conversation`, `--by`, `--to`, `--limit`); day files older than `[events] keep_days` days (default 30) are deleted. Its `kind` is `route`, `bind` or `unbind`; a route's `via` is `binding`, `rule`, `router`, `operator-dm`, or, for a tag or a DM with the bot nothing delivered, `none` (no step took it: its sender was refused, no place hears it, or it tags an app that cannot hear it), `guard`, `tag-cap` or `table-full`. |
| Progress | Where is a session at? | What a session says on each reply (`progress`: in flight, next, needs you, `holder` (whose turn the next step is) with an optional `next_url`, and optionally an overview), or with `set_progress` when it has nothing to post, never posted: kept on its record (`SessionProgress`, app/progress.ts) and drawn on the Home board (Discord) and on Slack's Home tab. `progress: null` keeps all of it; a resume keeps it; a handoff or fork starts blank. `needs_you` lines, the **Needs you** status, the 🫵 On you block, grouping and ageing: [home-board-language.md](home-board-language.md). |
| Item | What is one thing a session carries? | A line of the Home board: `key` (what names it; links to `url`), `name` (2 to 4 words, what it is), `label` (up to 40 characters, where it stands, drawn as a tag after the name), `move` (the next act, verb first; drawn as a link when `move_url` names where it is done), `holder`, `since` (drawn only past a day, as `⚠ 2d`), `links` (a PR's link carries its CI mark), `builder` (a child session carrying it, drawn as its emoji and name). A session states items in `progress.overview`; for a session that states none, hydra writes its `needs_you` lines as items held by you and its work as its own item held by me. Fields, bounds and examples: `docs/home-board-language.md`. |
| Holder | Who does the move wait on? | `you` (the operator, the person hydra serves: never the session that spawned you), `me` (the session) or `{ external: "<who>" }` (a step waiting on the spawning session or another session is `{ external: "<session name>" }`). The groups of the board come from it, only: 🫵 On you, 🤖 On me, 🤼 On others, by default in this order. A session cannot group by anything else; a specialist may pick which groups its overview draws and in what order (`home_layout`), never without On you. A session also declares its own: `progress.holder` is whose turn its next step is, with the same three values; a turn of `you` is one need of the operator (the `next` step) unless `needs_you` lists something, and ends when the operator answers. That is the turn declared: the one the board, `list_sessions` and `hydra list --json` read is the **effective turn**, the declared one unless hydra sees otherwise, in this order: the session's status needs the operator (a dialog, a login, a usage limit, a plan to approve, a resume prompt), it owes the operator a reply (the operator's own message, and not for a declared `you`), it asked a session that has not answered (not for a declared `you`, nor after it declared a newer turn). [home-board-language.md](home-board-language.md#the-effective-turn). |
| Turn | Whose move is it now? | The holder of a session's next step: `you`, `me` or someone named. A session declares it; hydra reads the **effective turn** (`effectiveTurn`, `infra/home-status.ts`), the declared one unless a fact it holds says otherwise. Waiting on the operator is a turn; until pattern 10 is built, the status list still holds Needs you and Blocked for it. |
| Need | What does a session ask of the operator? | One ask, a `needs_you` line or an item whose holder is `you`; it is open until the operator answers it (`openNeed`, `infra/home-status.ts`). It leads the board. |
| Status | What does hydra see the session doing? | One of a closed list (`HOME_STATUSES`, `shared/home-board.ts`): what hydra observes about the process. The target, pending pattern 10 of the session-state language: it never says whose move it is, so `needs_you` and `blocked`, still in the list today, become turns. Drawn only when the session is in trouble (`inTrouble`). |
| Session-state language | One word for each idea, on every surface? | How a session reports, how hydra decides and how any surface shows, as 24 named patterns: [session-state-language.md](session-state-language.md). Home, the Slack tab, thread titles and the session lists are each a configuration of it. |
| Layout | What does a surface draw, in what order? | An ordered list of modules from a closed list (the three holder groups, the tree, idle, recent): the surface's whole choice, and no more. Data makes modules, modules make layouts, each surface picks one. A gateway has a default (`HomeLayout`, `HOME_DRAWING`); `[home.<surface>]` in `hydra.toml` may order the modules, drop `tree`, `idle` and `recent` (each counted in one line), and root the tree at one session. It may never draw text, group by anything but holder, drop On you, On me or On others, or hide a need, a session in trouble, a wait past a day or the count of what was cut: each is a load error. [home-board-language.md](home-board-language.md#layouts). |
| Home board | What does the operator read? | Every session's items on one page, drawn in its layout: on Discord by `/action_items` (what waits on you, on me and on others) and `/sessions` (the tree), each for every session or for one session's tree; on Slack's Home tab only when `[home.slack]` is set (otherwise the older classic tab, which does not use the language). A data shape sessions send, not a language to parse; only its layout is in `hydra.toml`. |
| Disown | Who answers for this session? | The act that ends a spawner's hold on a session it spawned: it answers to the operator alone from then on, as a specialist's session does. Its spawner can no longer kill or peek at it, gets no notice when it ends, is owed no report, and may not spawn into or destroy its thread once it ends (the thread's lineage is the operator's and main's). The spawner, main and the operator may disown it, never the session itself, nor a protocol participant. It holds through a handoff, revive and recovery. Nothing is killed and the session is not woken. `disown_session` (a session for its own children, only when the operator asks; main for any), `hydra disown <name>` (the operator's shell, which has no session identity; from a session's shell, only its spawner; main uses the tool); decided by `decideDisown`, done by `disownSession` (`app/disown.ts`). The record keeps `parentId: null`, and the thread's old spawner as history only, which nothing that grants authority reads. |
| Guard | May this sender's message go through? | The operator's command (`[guard]`) that judges a non-operator's Slack message after routing: deliver, redirect, hold or drop. |
| Decision | What must the operator choose? | (On only with `[decisions] enabled = true`; off by default.) A question a session puts to the operator with the `decision` tool: 2 to 4 options, each a button's whole label, and the session's guess at the operator's choice (`pick`), its green button. The operator's tap answers it, or the thread's session records a typed reply (`answer_decision`) by its message id, which hydra reads to check the operator wrote it; the answer the operator gave last counts. It may name a `case` and `topic` (one case holds one open decision per topic), carry the asker's `token`, and expire unanswered (`expires_in`): silence is never an answer. The thread's session voids one whose case moved on (`void_decision`). It is open only while a session is in its thread. Logged in `<state dir>/decisions.jsonl` and listed with `decisions`. The card, the states and the log: [decisions.md](decisions.md). |

A schedule is the one name for a clock that sends a message to a specialist; `job` is its old name. An audience is not a key: it is derived from who `reachable_by` lets reach a specialist, and the places its `[[rules]]` send to it.

In code: the gateways are `gateways/`, what each platform can do is its `GatewayProfile` in `shared/gateways/` (outside the folders that own a platform's name, code that differs by platform asks a capability there), the Slack connector is `connectors/slack/`, an Inbound is `Inbound` in `routing/route.ts`, a Target is `Target` in `app/targets.ts`, and the restricted layer is `app/restricted.ts`. `diagrams/core.mmd` is the picture below; a test checks that every path and symbol named here and in `diagrams/core.mmd` exists.

```mermaid
flowchart LR
  GW["<b>Gateway</b><br/>Discord or Slack"] --> MN(["main<br/>the operator's harness"])
  AP["<b>App</b><br/>a Slack app"] --> CN["<b>Connector</b><br/>Slack, GitHub, a clock"]
  CN -- "Slack" --> IN["<b>Inbound</b><br/>what arrived"]
  PE["<b>Person, roles</b><br/>who sent it"] --> IN
  PL["<b>Place</b><br/>where it happened"] --> IN
  TR["<b>Trigger</b><br/>why it counts"] --> IN
  CV["<b>Conversation</b><br/>which exchange"] -.-> TR
  IN --> RU{{"<b>Rule</b><br/>place, person, target:<br/>first match wins"}}
  RU --> TG(["<b>Target</b><br/>who receives it"])
  CN -. "GitHub watch, clock job:<br/>target named at creation" .-> TG
  RU -. "route" .-> EV["<b>Event</b><br/>what hydra decided,<br/>read with hydra events"]
  CV -. "bind, unbind" .-> EV
  TG --> SP["<b>Specialist</b><br/>a named session,<br/>refilled when it ends"]
  SP -.-> RS["<b>Restricted specialist</b><br/>knows only what its<br/>audience can already see"]
  SP -.-> WC["<b>Write-confined specialist</b><br/>the operator's account,<br/>writes only in its workdir"]
  DO["<b>Disown</b><br/>a spawner lets go: the session<br/>answers to the operator alone"] -. "no owner, as a specialist's session has none" .-> SP
  SE["<b>Progress</b><br/>what a session says on each reply"] --> TN["<b>Turn</b><br/>whose move it is, unless hydra sees otherwise (effectiveTurn)"]
  SL["<b>Session-state language</b><br/>25 patterns: how a session reports,<br/>hydra decides, a surface shows"] -.-> SE
  ST["<b>Status</b><br/>what hydra sees the session doing,<br/>a closed list"] -.-> TN
  TN --> ND["<b>Need</b><br/>one ask of the operator,<br/>open until answered"]
  TN --> IT["<b>Item</b><br/>one thing it carries (a name, a label of where it stands),<br/>held by you (the operator), me or others"]
  IT --> LA["<b>Layout</b><br/>the modules a surface draws,<br/>in order, from a closed list"]
  LA --> BD["<b>Home board</b><br/>every session's items,<br/>one renderer per platform"]
  GW -. "draws" .-> BD
  SP -. "asks" .-> DC["<b>Decision</b><br/>a choice put to<br/>the operator"]
  classDef core fill:#ecfdf5,stroke:#10b981,color:#1f2937
  classDef step fill:#eef2ff,stroke:#6366f1,color:#1f2937
  classDef gate fill:#fff7ed,stroke:#f97316,color:#1f2937
  classDef board fill:#fdf2f8,stroke:#ec4899,color:#1f2937
  class TG,SP,RS,WC,MN,DC core
  class GW,AP,CN,IN,PE,PL,TR,CV,EV step
  class SL,SE,ST,TN,ND,IT,LA,BD board
  class RU gate
```

**Route or name.** Route when the recipient depends on each event's sender and place: Slack, where a rule picks the target per event. Name the target when the subscriber chose it at creation: a GitHub watch or a clock job, set once.
Both end in `deliverToTarget`, so a restricted specialist's audience is checked the same way at delivery (`deliveryRefusal`).
