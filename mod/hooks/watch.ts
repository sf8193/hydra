// PR URLs a `gh pr create` or `gt submit` printed, as the github.com URLs watch_pr takes.
// gh prints github.com/<o>/<r>/pull/<n>; gt prints app.graphite.com/github/pr/<o>/<r>/<n>.
export function submittedPrUrls(command: string, output: string): string[] {
  // Where a command starts, so `grep "gt submit"` printing someone else's PR watches nothing. `gt s`/`gt ss` are submit aliases.
  if (!/(?:^|[;&|(]\s*)(?:gh\s+pr\s+create|gt\s+(?:submit|ss|s))\b/.test(command)) return []
  const urls = new Set<string>()
  for (const m of output.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g)) urls.add(`https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`)
  for (const m of output.matchAll(/app\.graphite\.(?:com|dev)\/github\/pr\/([\w.-]+)\/([\w.-]+)\/(\d+)/g)) urls.add(`https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`)
  return [...urls]
}

// Folders a `git worktree add` (also `git -C <dir> worktree add`, `FOO=1 git`, `git --no-pager`, `git -c k=v`) names, as absolute paths,
// for adopt_worktree. Best effort: `~`, `$HOME`, a relative path and an earlier `cd <dir>` are resolved; a variable or subshell is skipped.
// These are candidates only: the mod reports one only if it did not exist before the command and does after (register.ts), and the
// daemon asks git what the folder is, so a wrong guess (or text that merely mentions the command) is refused, never trusted.
const TOKEN = /"[^"]*"|'[^']*'|\S+/g
const unquote = (t: string) => t.replace(/^(["'])(.*)\1$/, '$2')
const WITH_VALUE = new Set(['-b', '-B', '--orphan', '--reason'])

function resolveIn(base: string, p: string): string {
  const out: string[] = []
  for (const part of (p.startsWith('/') ? p : `${base}/${p}`).split('/')) {
    if (part === '..') out.pop()
    else if (part && part !== '.') out.push(part)
  }
  return `/${out.join('/')}`
}

export function addedWorktrees(command: string, cwd: string, home: string): string[] {
  const at = (base: string, t: string): string | undefined => {
    const p = unquote(t).replace(/\)+$/, '').replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home)
    return p.includes('$') || p.includes('`') ? undefined : resolveIn(base, p)
  }
  const found: string[] = []
  let dir = cwd
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const t = (segment.match(TOKEN) ?? []).map(unquote)
    if (t[0]) t[0] = t[0].replace(/^\(+/, '')
    while (/^\w+=/.test(t[0] ?? '')) t.shift()
    if (t[0] === 'cd' && t[1]) { dir = at(dir, t[1]) ?? dir; continue }
    if (t[0] !== 'git') continue
    let base = dir
    let i = 1
    for (; t[i]?.startsWith('-'); i++) {
      if (t[i] === '-C' && t[i + 1]) base = at(base, t[++i]) ?? ''
      else if (t[i] === '-c') i++
    }
    if (!base || t[i] !== 'worktree' || t[i + 1] !== 'add') continue
    for (i += 2; i < t.length; i++) {
      if (WITH_VALUE.has(t[i])) { i++; continue }
      if (t[i].startsWith('-')) continue
      const p = at(base, t[i])
      if (p) found.push(p)
      break
    }
  }
  return found
}
