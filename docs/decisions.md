# Decisions

**Off unless you turn it on.** `[decisions] enabled = true` in `hydra.toml` (read at each use, so an edit applies at once). Off, hydra is as it was without decisions: sessions are offered no decision tool, no card is drawn, no notice is held, no file of decisions is written, the `decisions` command is an ordinary message, and a tap on a card left from when it was on is told that decisions are turned off and records nothing. Every session's startup instructions follow the switch as it stood at launch (the launch tells its bridge, `HYDRA_DECISIONS=1`), so a session started while it is off is told nothing about the decision tool; a Codex or agy session also lists its tools at launch, so it follows the switch at its next launch, and its calls are refused meanwhile. A `hydra.toml` that does not load (a garbled `enabled`) fails closed at boot, where decisions are off; a running daemon keeps its last good config at a reload, so decisions stay as they were.

A session that needs the operator to choose puts the choice to them as a card with buttons, in its own thread, instead of asking in prose. Hydra posts the card, records it in `<state dir>/decisions.jsonl` (the one owner of whether a decision is closed; it survives a daemon restart), and tells the session what the operator chose. Hydra never decides: it records, and it shows.

The states a decision moves through: [decision-states.mmd](../diagrams/decision-states.mmd) ([picture](../diagrams/decision-states.png)). The words: [concepts.md](concepts.md#core-abstractions).

## Ask and answer

A session calls the `decision` tool with a question, 2 to 4 options and its **pick**: its guess at what the operator would choose.

- **The card.** The question in bold, its context as one bullet per line, and, as the green button, the session's pick. Each option is its button's whole label: one longer than the gateway's limit is refused, never cut. A card is one message; one too long to leave room for how it ends is refused. An expiry shows in the reader's own time, with how long until it where the gateway draws that live.
- **The answer.** The operator's tap on an option answers it. A typed reply is recorded by the thread's session with `answer_decision`, by the message's id: hydra reads that message itself and checks the operator wrote it, after the card was posted and before its expiry. `none` records a reply that rejects every option. Hydra says what it recorded back in the thread ("Recorded: B · option"), so the operator can correct a misreading; the counts trust the session's reading until they do. When the operator answers again, the answer they gave last counts.
- **How it ends.** The card says: `✅ You chose …` (with `(my pick)` or `(my pick was …)`), `✅ Answered in the thread: …`, `⏳ Expired unanswered.` or `🚫 Voided by …`. A tap on a card that has closed is refused and says why.
- **Case and topic.** A decision may name the `case` it belongs to (an incident, a ticket), across threads and sessions, and a `topic` within it. One case holds one open decision per topic; no topic counts as a topic of its own. Both are opaque to hydra, which only compares them.
- **Token.** The asker's own marker of its case's state, given back with the answer and with an expiry, so it can re-check the case before acting.
- **Expiry.** `expires_in` (like `90m`, `12h`, `2d`; at most 7 days). Unanswered by then, hydra closes it as expired, takes its buttons off and tells the asker, which applies its own default. Silence is never an answer: a reply sent at or after the expiry answers nothing. A reply sent before it still counts, even if the expiry was already written.
- **Void.** The thread's session voids a decision whose case moved on (`void_decision`, with a `reason`), open or answered. A void is final: no later answer counts. An answer the operator gave before it still counts in the measures: a session cannot void away a miss.
- **Open.** A decision is open while it is not closed and not past its expiry; the log alone decides. With no session in the thread it stays open and listed: the notice of a tap or an expiry is written to `decision-notices.json` in the state folder before it is sent, and kept until a session took it: it is delivered when a session registers in the thread or takes it, and at every 30 s sweep after (at least once: its id and token make a repeat safe, so a session on a permission dialog, or a restart in the middle, loses nothing). A notice goes only to a session in its own thread, and one older than 24 h is dropped, with a line in the daemon log (a destroyed thread drops what was held). A decision is closed only by an answer, its expiry or a void.
- **Which close counts.** A void outranks everything; the operator's answer outranks hydra's own close (an expiry); between answers, the newest evidence.

`decisions` in chat lists what is open, oldest first: the thread, the session, its age, its case and topic, its question and its pick.

## Rules files and kinds

**Rules files.** `[operator_rules]` in `hydra.toml` lists the operator's own rules files (`files`). Sessions read them in their context to guess the operator's pick. A session cites the rule it relied on in its exact words, from one line, at least three of them; hydra finds them once across the listed files (more than once, or none, refuses the citation) and shows the rule with its file's name on the card. A file hydra cannot read refuses.

A rules file sits in the work folder, where a session can write it, so a rule is cited, by an ask or a confirm-first or an act, only while its file is as the operator approved it; and the lines a session writes on a card (question, context, what it did) never start as hydra's own do (the rule line, a warning: not with the mark, with an invisible character before it, or with a `:name:` shortcode that a platform draws as the mark), and the rule it quotes, its options, its case and its topic are one line each, so a card's rule line is hydra's alone. Hydra keeps the approved text of each listed file in `rules-approved.json` in its state folder (written at `hydra init` and when the operator approves a config proposal for the file; no session reads it). A proposal for the file is shown as a diff against that text, so a line a session added directly shows up in it, and the whole file is shown when none is on record. A proposal identical to a file that changed outside one is allowed: approving it is how the operator accepts the hand edit. A file never recorded or changed since (a session edited it directly) backs nothing: an ask or a confirm-first citing it is refused, an act on it is posted as outside its rule, and the operator is told once in the thread that it changed outside a proposal. An install from before this record approves a file by a proposal for it (`hydra config propose --file`) or by `hydra init`.

**Kinds**, from the operator's most say to least:

| Kind | What it is | Rule |
|---|---|---|
| `ask` | The operator chooses among options (the default). | optional; if cited, it must be found |
| `confirm` | A prepared act behind one tap: two options, such as "Do it" and "Not now". | required |
| `act` | `act_and_report`: the session already acted on a rule and reports it, with one Override button. Hydra cannot undo what it did not do. | cited; an act on none or outside its rule is posted anyway, marked on its card, recorded with why (`breach`) |

A rules file's ceiling caps the kind its rules may back: `ask_only` files back an ask only, `confirm` files an ask or a confirm-first, every other listed file any. A decision is posted as one of the first two (an `asked` line, a question); an act is its own `acted` line, never open and never expiring, and the session cannot void it.

**Overrides.** The operator's Override on an act tells the session to reverse what it did, and is recorded as a miss. A miss is a decision whose guess did not hold: an answer other than the pick, an overridden act, or an act outside its rule (whatever the operator does).

**Editing rules.** Rule edits are config proposals, not decisions: `hydra config propose --file <rules file> [--cites <ids>] --why <reason> <copy>` shows the operator the diff with Approve and Reject, and only their tap writes the file (a backup is kept; hydra never commits it, and never moves a rule between files). `--cites` names the misses the edit answers (not ones the proposing session asked itself, nor ones another waiting edit cites); they are marked reviewed once the operator applies or rejects the edit.

**Reviewing misses.** `scripts/decision-misses.ts <state dir>` prints the misses no review has seen, for a schedule's check (the commented `[schedules.rules-review]` in `hydra.example.toml`); `--reviewed <id>…` marks some seen without an edit.

**`hydra init`** asks for the operator's rules file, or starts `RULES.md` from a template in the work folder, and writes `[operator_rules]`, recording that file as approved.
