// How long the daemon waits for each RPC to a remote host (`WsHost`): the far side's own worst case plus a margin.

import type { InteractAction, WorktreeOp } from '../../shared/host-protocol.js'
import type { WireArgs, WireOp } from '../../shared/host-wire.js'
import { BRIDGE_SYNC_LAUNCH_WAIT_MS } from '../claude-launch-cmd.js'
import { CUT_TIMEOUT_MS } from '../claude-fork.js'
import { CREATE_SESSION_TIMEOUT_MS, TMUX_TIMEOUT_MS } from '../tmux.js'
import { ADOPT_WORKTREE_BUDGET_MS, CLEAN_SCRATCH_BUDGET_MS, CREATE_WORKTREE_BUDGET_MS, DESTROY_WORKTREE_BUDGET_MS, REATTACH_WORKTREE_BUDGET_MS, REMOVE_ADOPTED_BUDGET_MS } from '../worktree-manager.js'
import { INTERACT_TIMEOUT_MS, KILL_TIMEOUT_MS, SCREEN_TIMEOUT_MS } from './local-host.js'

/** Margin beyond a far-side op bound so the remote host times out first and reports why. */
const TRANSPORT_MARGIN_MS = 3_000
/** Default timeout for host tasks without an explicit caller timeout (`detect_pr`, `pre_handoff`). */
const TASK_DEFAULT_MS = 30_000

const interactFarMs = (kind: InteractAction['kind'], exact?: boolean): number =>
  INTERACT_TIMEOUT_MS * ((kind === 'paste' ? 3 : kind === 'literal' ? 2 : 1) + (exact ? 1 : 0))

const WORKTREE_TIMEOUT_MS: Record<WorktreeOp['kind'], number> = {
  create: CREATE_WORKTREE_BUDGET_MS + TRANSPORT_MARGIN_MS,
  destroy: DESTROY_WORKTREE_BUDGET_MS + TRANSPORT_MARGIN_MS,
  remove_adopted: REMOVE_ADOPTED_BUDGET_MS + TRANSPORT_MARGIN_MS,
  clean_scratch: CLEAN_SCRATCH_BUDGET_MS + DESTROY_WORKTREE_BUDGET_MS + TRANSPORT_MARGIN_MS,
  audit: 30_000,
  reattach: REATTACH_WORKTREE_BUDGET_MS + TRANSPORT_MARGIN_MS,
  adopt: ADOPT_WORKTREE_BUDGET_MS + TRANSPORT_MARGIN_MS,
  unpushed: 20_000,
}

/** How long each op may take before the daemon gives up on its answer. */
export const TIMEOUT_MS: { [K in WireOp]: (args: WireArgs[K]) => number } = {
  snapshot: () => 5_000,
  screen: () => SCREEN_TIMEOUT_MS + TRANSPORT_MARGIN_MS,
  interact: args => interactFarMs(args.action.kind, args.target.exact) + TRANSPORT_MARGIN_MS,
  start: () => CREATE_SESSION_TIMEOUT_MS + TRANSPORT_MARGIN_MS,
  launch: () => CREATE_SESSION_TIMEOUT_MS + BRIDGE_SYNC_LAUNCH_WAIT_MS + 7_000 + TRANSPORT_MARGIN_MS,
  stop: () => KILL_TIMEOUT_MS + TMUX_TIMEOUT_MS + TRANSPORT_MARGIN_MS,
  clean_launch_files: () => 5_000,
  worktree: args => WORKTREE_TIMEOUT_MS[args.kind],
  put: () => 30_000,
  pull: args => (args.kind === 'cited_resolve' || args.kind === 'cited_read' ? 15_000 + TRANSPORT_MARGIN_MS : 30_000),
  task: args => (args.kind === 'ask_fork' ? args.timeoutMs + TRANSPORT_MARGIN_MS : args.kind === 'cut_fork' ? CUT_TIMEOUT_MS + TRANSPORT_MARGIN_MS : TASK_DEFAULT_MS),
}
