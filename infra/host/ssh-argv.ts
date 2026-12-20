/** The PATH a command run over a non-interactive ssh shell gets: the two usual Homebrew folders first. The remote shell expands `$PATH`. */
export const FAR_PATH = 'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH'

/** The ssh command line (program first) for `hydra attach` to a session whose tmux is on `via`: an interactive terminal, host keys checked, tmux run under `FAR_PATH`. Only the target and the tmux name are in it. */
export const attachArgv = (via: string, tmuxTarget: string): string[] =>
  ['ssh', '-t', '-o', 'StrictHostKeyChecking=yes', '--', via, 'env', FAR_PATH, 'tmux', 'attach', '-t', tmuxTarget]
