# Decisions

**Off unless you turn it on.** `[decisions] enabled = true` in `hydra.toml` (read at each use, so an edit applies at once). Off, hydra is as it was without decisions: sessions are offered no decision tool, no card is drawn, no notice is held, no file of decisions is written, the `decisions` command is an ordinary message, and a tap on a card left from when it was on is told that decisions are turned off and records nothing. A Codex or agy session lists its tools when it launches, so it follows the switch at its next launch; its calls are refused meanwhile.

A session that needs the operator to choose puts the choice to them as a card with buttons, in its own thread, instead of asking in prose. Hydra posts the card, records it in `<state dir>/decisions.jsonl` (the one owner of whether a decision is closed; it survives a daemon restart), and tells the session what the operator chose. Hydra never decides: it records, and it shows.

The states a decision moves through: [decision-states.mmd](../diagrams/decision-states.mmd) ([picture](../diagrams/decision-states.png)). The words: [concepts.md](concepts.md#core-abstractions).

## Ask and answer

A session calls the `decision` tool with a question, 2 to 4 options and its **pick**: its guess at what the operator would choose.

- **The card.** The question in bold, its context as one bullet per line, and, as the green button, the session's pick. Each option is its button's whole label: one longer than the gateway's limit is refused, never cut. A card is one message; one too long to leave room for how it ends is refused. An expiry shows in the reader's own time, with how long until it where the gateway draws that live.
- **The answer.** The operator's tap on an option answers it. A typed reply is recorded by the thread's session with `answer_decision`, by the message's id: hydra reads that message itself and checks the operator wrote it, after the card was posted and before its expiry. `none` records a reply that rejects every option. When the operator answers again, the answer they gave last counts.
- **How it ends.** The card says: `✅ You chose …` (with `(my pick)` or `(my pick was …)`), `✅ Answered in the thread: …`, `⏳ Expired unanswered.` or `🚫 Voided by …`. A tap on a card that has closed is refused and says why.
- **Case and topic.** A decision may name the `case` it belongs to (an incident, a ticket), across threads and sessions, and a `topic` within it. One case holds one open decision per topic; no topic counts as a topic of its own. Both are opaque to hydra, which only compares them.
- **Token.** The asker's own marker of its case's state, given back with the answer and with an expiry, so it can re-check the case before acting.
- **Expiry.** `expires_in` (like `90m`, `12h`, `2d`; at most 7 days). Unanswered by then, hydra closes it as expired, takes its buttons off and tells the asker, which applies its own default. Silence is never an answer: a reply sent at or after the expiry answers nothing. A reply sent before it still counts, even if the expiry was already written.
- **Void.** The thread's session voids a decision whose case moved on (`void_decision`, with a `reason`), open or answered. A void is final: no later answer counts.
- **Open.** A decision is open while it is not closed and not past its expiry; the log alone decides. With no session in the thread it stays open and listed: the notice of a tap or an expiry is written to `decision-notices.json` in the state folder before it is sent, and kept until a session took it: it is delivered when a session registers in the thread or takes it, and at every 30 s sweep after (at least once: its id and token make a repeat safe, so a session on a permission dialog, or a restart in the middle, loses nothing). A notice goes only to a session in its own thread, and one older than 24 h is dropped, with a line in the daemon log (a destroyed thread drops what was held). A decision is closed only by an answer, its expiry or a void.
- **Which close counts.** A void outranks everything; the operator's answer outranks hydra's own close (an expiry); between answers, the newest evidence.

`decisions` in chat lists what is open, oldest first: the thread, the session, its age, its case and topic, its question and its pick.
