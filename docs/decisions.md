# Decisions

**Off unless you turn it on.** `[decisions] enabled = true` in `hydra.toml` (read at each use, so an edit applies at once). Off, hydra is as it was without decisions: sessions are offered no decision tool, no card is drawn, no notice is held, no file of decisions is written, the `decisions` command is an ordinary message, and a tap on a card left from when it was on is told that decisions are turned off and records nothing. Turning it off again withdraws what is open: each waiting ask and standing act is closed as `withdrawn`, its card loses its buttons and says decisions were turned off, and its thread and the session in it are told to ask in prose. The same happens at boot, to what was open when the daemon last ran. Off, a thread deleted in the chat app ends its session as it always did, a kill is never held, and `kill_session` has no `drop_decisions`. Every session's startup instructions follow the switch as it stood at launch (the launch tells its bridge, `HYDRA_DECISIONS=1`), so a session started while it is off is told nothing about the decision tool; a Codex or agy session also lists its tools at launch, so it follows the switch at its next launch, and its calls are refused meanwhile. A `hydra.toml` that does not load (a garbled `enabled`) fails closed at boot, where decisions are off; a running daemon keeps its last good config at a reload, so decisions stay as they were.

A session that needs the operator to choose puts the choice to them as a card with buttons, in its own thread, instead of asking in prose. Hydra posts the card, records it in `<state dir>/decisions.jsonl` (the one owner of whether a decision is closed; it survives a daemon restart), and tells the session what the operator chose. Hydra never decides: it records, and it shows.

The states a decision moves through: [decision-states.mmd](../diagrams/decision-states.mmd) ([picture](../diagrams/decision-states.png)). The words: [concepts.md](concepts.md#core-abstractions).

## Ask and answer

A session calls the `decision` tool with a question, 2 to 4 options and its **pick**: its guess at what the operator would choose.

The web app draws an open card from `decisions.jsonl` as buttons under what the session needs; a tap can be undone for 3 seconds, and on a desk the letters a to d tap the oldest open card. Later (2 hours, or 8:00) takes a question off the count and the alerts until then; a session can be muted, which stops its alerts only. Both are kept in `web-quiet.json` in the state folder, with the reminders cleared one by one. It shows no why row.

- **The card.** The question in bold, its context as one bullet per line, and, as the green button, the session's pick. Each option is its button's whole label: one longer than the gateway's limit is refused, never cut. A card is one message; one too long to leave room for how it ends is refused. An expiry shows in the reader's own time, with how long until it where the gateway draws that live.
- **The answer.** The operator's tap on an option answers it. A typed reply is recorded by the thread's session with `answer_decision`, by the message's id: hydra reads that message itself and checks the operator wrote it, after the card was posted and before its expiry. `none` records a reply that rejects every option. Hydra says what it recorded back in the thread ("Recorded: B · option"), so the operator can correct a misreading; the counts trust the session's reading until they do. When the operator answers again, the answer they gave last counts.
- **How it ends.** The card says: `✅ You chose …` (with `(my pick)` or `(my pick was …)`), `✅ Answered in the thread: …`, `⏳ Expired unanswered.` or `🚫 Voided by …`. A tap on a card that has closed is refused and says why.
- **Case and topic.** A decision may name the `case` it belongs to (an incident, a ticket), across threads and sessions, and a `topic` within it. One case holds one open decision per topic; no topic counts as a topic of its own. Both are opaque to hydra, which only compares them.
- **Token.** The asker's own marker of its case's state, given back with the answer and with an expiry, so it can re-check the case before acting.
- **Expiry.** `expires_in` (like `90m`, `12h`, `2d`; at most 7 days). Unanswered by then, hydra closes it as expired, takes its buttons off and tells the asker, which applies its own default. Silence is never an answer: a reply sent at or after the expiry answers nothing. A reply sent before it still counts, even if the expiry was already written.
- **Void.** The thread's session voids a decision whose case moved on (`void_decision`, with a `reason`), open or answered. A void is final: no later answer counts. An answer the operator gave before it still counts in the measures: a session cannot void away a miss. The voided card shows the reason and keeps a missed answer's why buttons (on every platform: the edit gives them again), so the operator can still say why, and the card keeps its void line after the why. A void after a why keeps the `Why:` line on the card, as a why after a void keeps the void line.
- **Open.** A decision is open while it is not closed and not past its expiry; the log alone decides. With no session in the thread it stays open and listed: the notice of a tap or an expiry is written to `decision-notices.json` in the state folder before it is sent, and kept until a session took it: it is delivered when a session registers in the thread or takes it, and at every 30 s sweep after (at least once: its id and token make a repeat safe, so a session on a permission dialog, or a restart in the middle, loses nothing). A notice goes only to a session in its own thread, and one older than 24 h is dropped, with a line in the daemon log (a destroyed thread drops what was held). A decision is closed only by an answer, its expiry or a void.
- **Which close counts.** A void outranks everything; the operator's answer outranks hydra's own close (an expiry); between answers, the newest evidence.

`decisions` in chat lists what is open, oldest first: the thread, the session, its age, its case and topic, its question and its pick.

## Rules files and kinds

**Rules files.** `[operator_rules]` in `hydra.toml` lists the operator's own rules files (`files`). Sessions read them in their context to guess the operator's pick. A session cites the rule it relied on in its exact words, from one line, at least three of them; hydra finds them once across the listed files (more than once, or none, refuses the citation) and shows the rule with its file's name on the card. A file hydra cannot read refuses.

A rules file sits in the work folder, where a session can write it, so a rule is cited, by an ask or a confirm-first or an act, only while its file is as the operator approved it; and a session has no hydra mark to place: the lines it writes on a card (question, context, what it did), its options, its case, its topic and a void's reason lose every mark hydra draws (and the shortcodes that draw them, and a Discord custom emoji) wherever they stand, so `⚠️` or `::warning::` in prose is dropped too, a run of spaces within a line becomes one (it tidies the gap a removed mark leaves), and no line starts with any other `:name:` shortcode (a custom emoji may look like a mark), however markdown opens or wraps it; no Slack block the card is split into begins that way either, even where a block is cut inside a line or begins after a code fence, and the rule it quotes, its options, its case, its topic and a void's reason are one line each, so a card's rule line is hydra's alone; a session cannot rewrite or delete a card with `edit_message` or `delete_message` (it voids the decision). Hydra keeps the approved text of each listed file in `rules-approved.json` in its state folder (written when the operator approves a config proposal for the file; no session reads it). A proposal for the file is shown as a diff against that text, so a line a session added directly shows up in it, and the whole file is shown when none is on record. When the file on disk is not that text, the proposal says so, and shows as a second diff what Approve does to the file as it is now: a line added by hand that it would remove, or one deleted by hand that it would put back (with no approved text on record, only when it would remove or change a line). A proposal identical to a file that changed outside one is allowed: approving it is how the operator accepts the hand edit. A file never recorded or changed since (a session edited it directly) backs nothing: an ask or a confirm-first citing it is refused, an act on it is posted as outside its rule, and the operator is told once in the thread, for each text the file takes on, that it changed outside a proposal. One edit cites at most 8 misses: the operator is shown each one Approve marks. An install from before this record approves a file by a proposal for it (`hydra config propose --file`).

**Kinds**, from the operator's most say to least:

| Kind | What it is | Rule |
|---|---|---|
| `ask` | The operator chooses among options (the default). | optional; if cited, it must be found |
| `confirm` | A prepared act behind one tap: two options, such as "Do it" and "Not now". | required |
| `act` | `act_and_report`: the session already acted on a rule and reports it, with one Override button. Hydra cannot undo what it did not do. | cited; an act on none or outside its rule is posted anyway, marked on its card, recorded with why (`breach`) |

A rules file's ceiling caps the kind its rules may back: `ask_only` files back an ask only, `confirm` files an ask or a confirm-first, every other listed file any. A decision is posted as one of the first two (an `asked` line, a question); an act is its own `acted` line, never open and never expiring, and the session cannot void it.

**Overrides.** The operator's Override on an act tells the session to reverse what it did, and is recorded as a miss. A miss is a decision whose guess did not hold: an answer other than the pick, an overridden act, or an act outside its rule (whatever the operator does).

**Editing rules.** Rule edits are config proposals, not decisions: `hydra config propose --file <rules file> [--cites <ids>] --why <reason> <copy>` shows the operator the diff with Approve and Reject, and only their tap writes the file (a backup is kept; hydra never commits it, and never moves a rule between files). `--cites` names the misses the edit answers (not ones the proposing session asked itself, nor ones another waiting edit cites); the operator sees each as one line (the question and their answer) in the proposal, and they are marked reviewed only when the operator applies the edit: a rejected one marks nothing.

**Reviewing misses.** `scripts/decision-misses.ts <state dir>` prints the misses no review has seen, for a schedule's check (the commented `[schedules.rules-review]` in `hydra.example.toml`); `--reviewed <id>…` marks some seen without an edit.

**A first rules file.** `hydra init` writes none: write the file, list it under `[operator_rules] files`, and approve it with a config proposal naming it (`hydra config propose --file <path>`): it is shown whole (attached as a file when it is too long for the message; on Slack, which can't attach it there, a file that long is refused), and its rules back confirm-first and act only once you approve it. With decisions off, `--file` is refused.

## Kills and destroys

A kill ends a session, not its thread's questions: the cards stay open, so a session that takes the thread next (main kills a session to revive it) finds them where they were. A kill, a handoff, a respawn, a crash and an idle end all leave them open. An answer given while no session is in the thread is held (`decision-notices.json`) and delivered to the next session that registers there; one nobody takes within a day is dropped, and the thread is told so, with the notice. A question with an expiry expires as before.

Only the thread's destroy ends its questions, since the thread is gone: by `destroy`, or deleted in the chat app. Whatever is still open in it is withdrawn then, whether or not a kill came first, and the parent channel is told which where it knows the parent (`destroy`, or a thread deleted in the chat app, with its session live, dead or gone: it is withdrawn from with nothing posted or edited in the deleted thread). Turning the switch off withdraws them too, in every thread.

- **Withdrawn.** A destroy closes the thread's waiting asks and standing acts as `withdrawn`, names them in the destroy's reply and in the parent channel where it is known (the thread's notice goes with it). An answer the operator gave, before or after, outranks the withdrawal. A withdrawn act keeps its card and loses its Override: no session is left that did it.
- **A session's destroy waits.** A session's `kill_session` with `destroy: true` (main's too: a kill is authority over the session, not over the operator's questions) is refused while the thread has asks waiting on the operator, and the refusal lists them, unless it passes `drop_decisions: true`. The same for `hydra kill --destroy` from a session's shell (its token checked) or from main's shell, unless `--drop-decisions`; only a shell with no session identity, the operator at a terminal, never waits. Acts do not hold a destroy.
- **A card posted as the thread is destroyed.** A card whose post was in flight when its thread was deleted lands in a thread that is gone. A destroyed thread is noted (in memory, for a day): a card whose post lands in it after the delete is withdrawn the moment it is recorded, with nothing edited or posted in the gone thread. A destroy the gateway declines still killed the session but withdrew nothing: the thread is still there, and its cards stay open.
- **A session's plain kill.** A kill without `destroy` (the tool, or `hydra kill` from a session's shell) is never held and leaves the thread's decision cards open. It does withdraw the thread's open items (`ThreadItem`, [concepts.md](concepts.md)), and names them in the thread and in the kill's reply. The two differ because a card waits for an answer that whoever takes the thread next can use, while an item is the killed session's own account of its work, which nobody is left to keep true. An end hydra brings by itself (a phase budget, an ephemeral `[done]`) and a crash, a handoff or a respawn withdraw neither. `drop_decisions` and `--drop-decisions` matter only with a destroy.
- **A session's other kills.** `hydra spawn` from a session records it as the new session's parent (`parentId`), as `spawn_session` does. `hydra kill` run from a session answers to the same rules as `kill_session`: only what it spawned (never itself, a sibling, a specialist's home session or a protocol participant). A caller that cannot show which session it is cannot kill at all. The parent link does more than the kill's authority: the spawner is told in its own thread when the child ends, the child nests under it on Home, it may peek at the child and send it a private message, and a live child holds the spawner from the idle reap. So a script that runs `hydra spawn` from a session's shell now gets a death notice per child and holds that session from idle reap while they live; this is intended, the same as for `spawn_session`. The operator can always kill any session. A `--destroy` waits on the thread's open decisions (or names `--drop-decisions`) for every session's shell, main's included; only a shell with no session identity, the operator at a terminal, never waits.
- **The operator.** The operator's own kill is never held.

## Measures and the why row

**Measures.** `decisions` ends with the measures to read together, since success is fewer asks while overrides stay low; the held rate alone misleads. A guess *held* when the operator chose its pick, or let its act stand. The first line counts the last two weeks; every other line is all time and says so:

- decisions posted per kind in the last 7 days and the 7 before, however they closed;
- guesses held per kind, by how answered (a tap, or a typed reply as the session read it) and per rule (by the line of the rules file it was found on: the 5 most cited, the rest counted);
- the override rate, over every act whose guess is judged (`guessHeld`: an act outside its rule is a miss whatever the operator does, and one withdrawn (its thread destroyed, or decisions turned off), inside its rule, is not judged); acts outside their rule;
- expired and voided counts;
- the median time to answer, from the question to the tap or typed reply;
- how often the operator said why, of the missed cards that offered a why row.

A decision of a kind this build does not know is in no measure.

**The why row.** A tap that misses the session's pick, or an Override, keeps one optional row on the card, *Why, if it helps?*:

| Button | Means | The session |
|---|---|---|
| `Not this time` | no lesson | is not told; the miss leaves the list a review reads, unless it is an act outside its rule: that speaks of the operator's preference, not of the rule, so it stays, marked as a one-off |
| `Never this kind` | never do this kind without asking (offered on a confirm-first or an act only: an ask already asked) | is told to ask first; a review drafts the ask-only rule line (for the rule the act cited, or a new line for its kind when it cited none) |
| `Other reason…` | said in the thread | is told to take the lesson from the operator's words |

One tap per close; a why said before a later answer changed the choice no longer counts. A held guess is never asked why, and a typed answer gets no row: its words are in the thread. The row offered is recorded on the close line (`offered`), so a miss from before the row counts for nothing.

![A closed card that missed its pick, with the why row: Not this time, Never this kind, Other reason…](images/decision-why-row.png)

## Home

A decision card waiting on the operator is a need of its session on the Home board (Discord's `/action_items`): in 🫵 On you, or else in its row (never in On me or On others, which list items held by someone), and the session reads *Needs you*; `hydra list` and `list_sessions` say the same. Hydra reads it from the log: a card still open. The Slack Home tab shows them when `[home.slack]` is set (the tab is then built from this board, past its row cap too). The classic tab, the default, reads its statuses elsewhere and shows none. A guest in a thread shows only the cards it asked itself. [home-board-language.md](home-board-language.md).

![The Home board with two open cards on one session: 2 on you, and the session reads Needs you](images/decision-home.png)

## Why hydra tells the builder that a PR ended, and not its parent

Decided by the operator on 2027-01-01 (decision `05c5b31432`). The session that asked for the merge (the builder) is told, once, that its PR merged or closed. Rejected: telling the parent only, and telling both.

- **A merge from Home.** The builder is told. The automatic watch of a session above it ends without a word: hydra knows who asked, and the parent hears the outcome from its builder, so its own notice would be the same news twice. A watch someone asked for (`watch_pr`) still tells its session.
- **A merge on GitHub.** Every watch on the PR that wakes on `close` (the default) tells its session, a parent's automatic one included: nobody tapped Merge for a known builder, so hydra silences none. One whose `wake_on` leaves `close` out ends without a word.
- **Until sessions write items.** A merge ask is what makes hydra follow a PR for a builder that has no watch on it, and no session writes one until Step 6 of the items work. Until then, a builder with no watch does not hear of a merge on GitHub.
