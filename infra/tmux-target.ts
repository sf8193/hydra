/**
 * The `-t` of every tmux call: the session named exactly this, or a window of it (`name:window`). Given a bare name that no
 * session has, tmux falls back to one that only starts with it, so a kill of `work` ends `work-local`, and keys meant for it land
 * there. `=` alone does not stop that: given `=work` and no such session, list-panes, select-window, new-window, rename-window and
 * link-window still act on another one. With the colon, each of them refuses. display-message alone never
 * refuses: it answers a missing session with empty values, and a missing window of a live one with that session's current pane.
 * Applied once: an exact target, or a pane id, given to it again names nothing.
 *
 * `scripts/check-owners.ts` refuses a target that is neither this nor a name that says it holds one (`exact…`, or a `paneId`, which
 * tmux never guesses at).
 */
export const exactTarget = (target: string): string => `=${target}${target.includes(':') ? '' : ':'}`
