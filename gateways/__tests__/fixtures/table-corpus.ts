// Markdown tables for the picture's tests and for rendering before/after PNGs by hand. Each is one table.
export const CORPUS: Record<string, string> = {
  example: `| Piece | What it gives us | What breaks without it |
|---|---|---|
| Contract-version header (new) | The server knows which contract this client was built against, so it can refuse an incompatible one with a clear error. | The server can't tell old from new clients. It either breaks them silently or guesses from the SDK version. |
| \`MIN_SPEC_VERSION\` (new) | One number, right next to the spec, that the PR author raises when they break something. It is the actual lock-out. | A breaking change ships and old clients get wrong data. |
| **CI rule** | A breaking change can't merge unless its author raised the contract major version and MIN_SPEC_VERSION. It catches the forgotten bump. | You rely on people remembering. #1989 is the example. |
| \`X-KYC-SDK-Version\` | Only this: when a bug report comes in, you can tell an SDK-code bug from a contract mismatch, and you can see which SDK builds are in use. | Nothing breaks. It is only a log field. |`,
  'many-short': `| Env | CPU | Mem | Up | Err | P50 | P99 |
|---|--:|--:|--:|--:|--:|--:|
| prod-east | 41% | 3.2G | 99.99 | 0 | 12ms | 80ms |
| prod-west | 38% | 2.9G | 99.98 | 2 | 14ms | 91ms |
| staging | 5% | 0.8G | 98.10 | 31 | 40ms | 400ms |`,
  'huge-prose': `| Note |
|---|
| The daemon restarts every session it owns when the config changes, then waits for each bridge to reconnect before it reports healthy; a session that never reconnects is revived from its last transcript, and one that has no transcript is spawned fresh with the same topic and thread. Operators see this as a short gap in replies, not a loss of history, and the whole sequence is logged line by line so a stuck revive can be told apart from a slow one. |`,
  'key-value': `| Key | Value |
|---|---|
| \`HYDRA_STATE_DIR\` | Where the daemon keeps sessions, mods and the idempotency log. Defaults to the home state folder. |
| **Platform** | Discord or Slack, picked at boot by \`CHAT_PLATFORM\`. |
| \`spawn_model\` | The model a new session starts on unless the specialist names its own. |`,
  'status-list': `| PR | Status | Notes |
|---|---|---|
| #1201 | merged | Adds the revive back-off and its tests, so a crash loop stops after three tries. |
| #1244 | open | Waiting on CI; the review asked for the guard to move into the owner file. |
| #1260 | draft | Not ready: the migration still writes both shapes. |`,
  'long-identifiers': `| Flag | Default | Effect |
|---|---|---|
| \`HYDRA_SPAWN_MODEL_OVERRIDE_ALL\` | unset | Picks the model for every specialist. |
| \`HYDRA_IDEMPOTENCY_LOG_RETENTION\` | 86400000 | How long a handled message id is remembered. |`,
  'unbreakable-wide': `| a | b | c | d | e | f |
|---|---|---|---|---|---|
| Internationalization | Interoperability | Unconstitutionally | Counterrevolutionary | Electroencephalograph | Disproportionately |
| x | y | z | w | v | u |`,
  'numbers-right': `| Fund | Committed | Called | Remaining |
|:--|--:|--:|--:|
| Fund I | 12,500,000 | 9,000,000 | 3,500,000 |
| Fund II, the opportunity vehicle | 40,000,000 | 5,250,000 | 34,750,000 |`,
  'code-heavy': `| Command | What it does |
|---|---|
| \`hydra restart discord\` | Restarts the daemon for that platform, then each session reconnects. |
| \`hydra health --daemon discord\` | Prints one line per session: connected, or why not. |
| \`bun scripts/check-owners.ts\` | Refuses destructive tmux or git calls outside the owner files. |`,
  'single-column': `| Rule |
|---|
| One owner per fact |
| Fail closed |`,
  'emoji-cjk': `| 状態 | Meaning |
|---|---|
| ✅ 完了 | The step finished and its output was kept. |
| ❌ 失敗 | The step failed; the next one did not start. |`,
  'twelve-columns': `| a | bb | ccc | dddd | e | ff | ggg | hhhh | i | jj | kkk | llll |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 22 | 333 | 4444 | 5 | 66 | 777 | 8888 | 9 | 10 | 111 | 1212 |
| lorem ipsum | dolor sit | amet consectetur | adipiscing elit | sed do | eiusmod tempor | incididunt ut | labore et | dolore magna | aliqua ut | enim ad | minim veniam |`,
  'six-column-cards': `| Service | Owner | Region | Failure mode | Runbook | Escalation |
|---|---|---|---|---|---|
| Authorization-gateway | Platform-infrastructure | us-east-1 | Certificate-rotation-stalls | https://runbooks.example.com/authorization-gateway/certificate-rotation/stalled-certificate-renewal/step-by-step-recovery | Page-the-primary-then-the-secondary |
| Ledger-reconciliation | Accounting-systems | eu-west-1 | Duplicate-settlement-detected | https://runbooks.example.com/ledger-reconciliation/duplicate-settlement | Open-an-incident-immediately |`,
}
