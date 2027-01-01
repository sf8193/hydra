import { shq } from '../exported-file.js'
import { exactTarget } from '../tmux-target.js'

/** The ssh program: named here once. */
export const SSH_BIN = 'ssh'

/** `StrictHostKeyChecking=yes`: an unknown or changed host key fails, whatever the operator's ssh config says. For every ssh the daemon or the CLI runs. */
export const HOST_KEY_FLAGS = ['-o', 'StrictHostKeyChecking=yes']

/** The PATH a command run over a non-interactive ssh shell gets: the two usual Homebrew folders first. The remote shell expands `$PATH`. */
export const FAR_PATH = 'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH'

/** The ssh command line (program first) for `hydra attach` to a session whose tmux is on `via`: an interactive terminal, host keys checked, tmux run under `FAR_PATH`. The far login shell reads this line again, so the tmux name is quoted. */
export const attachArgv = (via: string, tmuxTarget: string): string[] =>
  [SSH_BIN, '-t', ...HOST_KEY_FLAGS, '--', via, 'env', FAR_PATH, 'tmux', 'attach-session', '-t', shq(exactTarget(tmuxTarget))]
