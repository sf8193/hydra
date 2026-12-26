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

// A post this session makes on GitHub (a comment, a review, a reply): a `gh` command that posts one, or a GitHub MCP
// tool that does. The mod reports the call as it starts and again as it ends (register.ts), and the daemon's watch that
// delivers to this session skips what it posted (connectors/github/own-posts.ts):
// - `prs` and `numbers`: the PRs the call names, as github.com URLs, or as bare numbers when it names no repository
//   (`gh pr comment 12`, which means the checkout's). None named: the call may be on any PR the session watches.
// - `unlinked`: the call can post without printing a link to what it posted (`gh pr review`, an MCP review tool), so the
//   daemon judges it by time, on the PRs it names. Any other post is judged only by the links it printed (postedLinks).
// Other writes (resolving a thread, a merge, a label) are not posts. Best effort, like submittedPrUrls: a post missed here
// is delivered back to the session, as before.
export type GithubPost = { prs: string[]; numbers: number[]; unlinked: boolean }

/** The simple commands of a shell text, each as its words, unquoted. Quoted text and heredoc bodies are never commands. */
export function shellCommands(text: string): string[][] {
  const src = text.replace(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, m => m.slice(0, m.indexOf('\n')))
  const commands: string[][] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote = ''
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false }
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = [] }
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === quote) quote = ''
      else word += c === '\\' && quote === '"' && i + 1 < src.length ? src[++i] : c
    } else if (c === '"' || c === "'") { quote = c; inWord = true }
    else if (c === '\\' && i + 1 < src.length) { word += src[++i]; inWord = true }
    else if (/[;&|()\n]/.test(c)) endCommand()
    else if (/\s/.test(c)) endWord()
    else { word += c; inWord = true }
  }
  endCommand()
  return commands
}

const PRELUDE = new Set(['then', 'do', 'else', '!', 'time', 'command', 'exec'])
// Flags of `gh pr comment|review` and `gh issue comment` that take a value (the body may look like a PR).
const PR_VALUE_FLAGS = new Set(['-b', '--body', '-F', '--body-file', '-R', '--repo'])
const API_FIELD_FLAGS = new Set(['-f', '--raw-field', '-F', '--field', '--input'])
const API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview'])
// A GraphQL mutation that posts: addComment, addPullRequestReview, addPullRequestReviewThreadReply, submitPullRequestReview, …
const POSTING_MUTATION = /\bmutation\b[\s\S]*\b(?:add|submit|update)\w*(?:Comment|Review|Reply)\w*/

const prUrl = (o: string, r: string, n: string) => `https://github.com/${o}/${r}/pull/${n}`

export function githubPost(command: string): GithubPost | undefined {
  const post: GithubPost = { prs: [], numbers: [], unlinked: false }
  let posts = false
  const name = (owner: string | undefined, repo: string | undefined, n: string) => {
    if (owner && repo && !owner.startsWith('{')) post.prs.push(prUrl(owner, repo, n))
    else post.numbers.push(Number(n))
  }
  for (const words of shellCommands(command)) {
    let at = 0
    while (at < words.length && (PRELUDE.has(words[at]) || /^\w+=/.test(words[at]))) at++
    if (words[at] !== 'gh') continue
    const w = words.slice(at + 1)
    if ((w[0] === 'pr' && (w[1] === 'comment' || w[1] === 'review')) || (w[0] === 'issue' && w[1] === 'comment')) {
      posts = true
      if (w[1] === 'review') post.unlinked = true
      let repo: string | undefined
      let target: string | undefined
      for (let i = 2; i < w.length; i++) {
        const t = w[i]
        if (t === '-R' || t === '--repo') repo = w[++i]
        else if (t.startsWith('--repo=')) repo = t.slice(7)
        else if (PR_VALUE_FLAGS.has(t)) i++
        else if (!t.startsWith('-')) target ??= t
      }
      const url = target?.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)/)
      const [owner, name_] = repo?.split('/').slice(-2) ?? []
      if (url) name(url[1], url[2], url[3])
      else if (target && /^\d+$/.test(target)) name(owner, name_, target)
    } else if (w[0] === 'api') {
      let method: string | undefined
      let endpoint: string | undefined
      const fields: string[] = []
      for (let i = 1; i < w.length; i++) {
        const t = w[i]
        if (t === '-X' || t === '--method') method = w[++i]?.toUpperCase()
        else if (t.startsWith('--method=')) method = t.slice(9).toUpperCase()
        else if (/^-X\w/.test(t)) method = t.slice(2).toUpperCase()
        else if (API_FIELD_FLAGS.has(t)) fields.push(w[++i] ?? '')
        else if (/^--(?:raw-field|field|input)=/.test(t)) fields.push(t)
        else if (API_VALUE_FLAGS.has(t)) i++
        else if (!t.startsWith('-')) endpoint ??= t
      }
      if (endpoint === 'graphql') {
        if (fields.some(f => POSTING_MUTATION.test(f))) posts = true
        continue
      }
      const writes = method ? ['POST', 'PATCH', 'PUT'].includes(method) : fields.length > 0
      if (!writes || !endpoint || !/\/(?:comments|reviews|replies)(?:\/|$)/.test(endpoint)) continue
      posts = true
      const on = endpoint.match(/^\/?repos\/([^/]+)\/([^/]+)\/(?:pulls|issues)\/(\d+)/)
      if (on) name(on[1], on[2], on[3])
    }
  }
  if (!posts) return undefined
  return { prs: [...new Set(post.prs)], numbers: [...new Set(post.numbers)], unlinked: post.unlinked }
}

/**
 * What a call's output says it posted: links to items (…/pull/12#issuecomment-7, an anchor GitHub gives the item), and
 * the PR `gh pr review` reports it reviewed ("✓ Approved pull request o/r#12"). A PR the output merely mentions is not one.
 */
export function postedLinks(output: string): string[] {
  const urls = new Set<string>()
  // A PR and its conversation share a number: issues/<n> on a PR is the PR.
  for (const x of output.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)(#(?:issuecomment-|discussion_r|pullrequestreview-)\d+)/g))
    urls.add(`${prUrl(x[1], x[2], x[3])}${x[4]}`)
  for (const x of output.matchAll(/(?:Approved|Requested changes to|Reviewed) pull request ([\w.-]+)\/([\w.-]+)#(\d+)/g)) urls.add(prUrl(x[1], x[2], x[3]))
  return [...urls]
}

// A GitHub MCP tool that posts a comment or review (add_issue_comment, pull_request_review_write creating or submitting a
// review, …), and the PR its arguments name. A review tool may post without printing a link. A comment added to a
// pending review posts nothing until the review is submitted; resolving a thread or deleting a draft posts nothing.
const REVIEW_POSTS = new Set(['create', 'submit_pending'])
export function githubMcpPost(tool: string, args: Record<string, unknown>): GithubPost | undefined {
  if (!/github/i.test(tool) || !/comment|review/i.test(tool) || /(?:^|_)(?:get|list|read|search)(?:_|$)|request_copilot|to_pending_review/i.test(tool)) return undefined
  if (/review_write/i.test(tool) && !REVIEW_POSTS.has(String(args.method))) return undefined
  const n = args.pullNumber ?? args.pull_number ?? args.issue_number ?? args.issueNumber
  const { owner, repo } = args
  const named = (typeof n === 'number' || typeof n === 'string') && /^\d+$/.test(String(n))
  return {
    prs: named && typeof owner === 'string' && typeof repo === 'string' ? [prUrl(owner, repo, String(n))] : [],
    numbers: named && !(typeof owner === 'string' && typeof repo === 'string') ? [Number(n)] : [],
    unlinked: /review/i.test(tool),
  }
}

/**
 * The ticket a Linear MCP call on one issue came back with, for the web panel. Only what Linear answered, never the call's arguments.
 * Assumed, as no real reply was seen: JSON text, the issue itself or under `issue`, with `url` (linear.app/…/issue/KEY-1/…), `title`,
 * and its status as `status`, `state` or either one's `name`. Anything else is nothing.
 */
export function linearTicket(tool: string, output: string): { url: string; title: string; status?: string } | undefined {
  // A gateway's names end in a hex suffix.
  if (!/^mcp__.*linear.*_(?:get|create|update|save)_issue(?:__[0-9a-f]{4,})?$/i.test(tool)) return undefined
  let said: unknown
  try { said = JSON.parse(output) } catch { return undefined }
  const issue = ((said as { issue?: unknown } | null)?.issue ?? said) as Record<string, unknown> | null
  const { url, title, status, state } = issue ?? {}
  if (typeof url !== 'string' || typeof title !== 'string' || !url.includes('/issue/')) return undefined
  const name = [status, state].map(v => typeof v === 'string' ? v : (v as { name?: unknown } | null | undefined)?.name).find(v => typeof v === 'string')
  return { url, title, ...(typeof name === 'string' && { status: name }) }
}
