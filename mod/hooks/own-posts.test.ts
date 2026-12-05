import { expect, test } from 'claude-code/testing'
import { githubMcpPost, githubPost, postedLinks, shellCommands } from './watch.ts'

const PR = (n: number) => `https://github.com/o/r/pull/${n}`
const post = (prs: string[], numbers: number[] = [], unlinked = false) => ({ prs, numbers, unlinked })

// Regression guarded: a comment the session posts with gh is not reported, so its watch delivers it back to it.
test('gh pr comment, gh issue comment and gh pr review post, on the PR they name; only a review can post without a link', () => {
  expect(githubPost('gh pr comment https://github.com/o/r/pull/12 --body hi')).toEqual(post([PR(12)]))
  expect(githubPost('gh issue comment https://github.com/o/r/issues/12 -b hi')).toEqual(post([PR(12)]))
  expect(githubPost('gh pr comment 12 -R o/r -b hi')).toEqual(post([PR(12)]))
  expect(githubPost('gh pr review 12 --comment -b "nit"')).toEqual(post([], [12], true))
  expect(githubPost('cd ~/x && GH_PAGER= gh pr review --approve')).toEqual(post([], [], true))
})

test('the PR is the command\'s own argument: a body that names another PR does not count', () => {
  expect(githubPost('gh pr review 12 --comment -b "see #13 and https://github.com/o/r/pull/13"')).toEqual(post([], [12], true))
  expect(githubPost('gh pr comment 12 -b "re https://github.com/o/r/pull/12#issuecomment-5"')).toEqual(post([], [12]))
})

// Blocker: resolving a thread, merging or labelling printed no link, and was taken for a post on every watched PR.
test('a write that is not a comment or review is not a post', () => {
  for (const c of [
    `gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id } } }'`,
    'gh api -X PUT repos/o/r/pulls/12/merge', 'gh api repos/o/r/issues/12/labels -f labels[]=bug',
    'gh pr merge 12 --squash', 'gh pr edit 12 --add-label bug', 'gh api -X POST repos/o/r/pulls/12/requested_reviewers -f reviewers[]=x',
  ]) expect(githubPost(c)).toBeUndefined()
})

test('gh api posts with a writing method or fields on a comments, reviews or replies endpoint, unless it says GET', () => {
  expect(githubPost('gh api repos/o/r/pulls/12/comments -f body=hi -f commit_id=abc')).toEqual(post([PR(12)]))
  expect(githubPost('gh api -X POST repos/o/r/issues/12/comments --input c.json')).toEqual(post([PR(12)]))
  expect(githubPost('gh api -X POST repos/{owner}/{repo}/pulls/12/reviews -f event=COMMENT')).toEqual(post([], [12]))
  expect(githubPost('gh api --method=PATCH repos/o/r/pulls/comments/5 -f body=x')).toEqual(post([]))
  expect(githubPost('gh api repos/o/r/pulls/12/comments')).toBeUndefined()
  expect(githubPost('gh api -X GET search/issues -f q=repo:o/r')).toBeUndefined()
})

test('a GraphQL call posts only with a posting mutation', () => {
  expect(githubPost(`gh api graphql -f query='query { repository(owner:"o", name:"r") { pullRequest(number: 12) { id } } }'`)).toBeUndefined()
  expect(githubPost(`gh api graphql -f query='mutation { addPullRequestReviewThreadReply(input: {body: "x"}) { comment { id } } }'`)).toEqual(post([]))
  expect(githubPost(`gh api -X POST graphql -f query='query { viewer { login } }'`)).toBeUndefined()
})

test('a post on a later line, after then, or beside a read, is still a post; a read beside it stays a read', () => {
  expect(githubPost('git push\ngh pr comment 12 -b hi')).toEqual(post([], [12]))
  expect(githubPost('if true; then gh pr comment 12 -b hi; fi')).toEqual(post([], [12]))
  expect(githubPost('gh pr comment 12 -b hi && gh pr checks 12 --watch')).toEqual(post([], [12]))
  expect(githubPost('gh api repos/o/r/issues/12/comments -f body=x && gh api -X GET repos/o/r/pulls/13')).toEqual(post([PR(12)]))
})

// Extra: text inside quotes and heredoc bodies is data, not a command.
test('quoted text and heredoc bodies are not commands', () => {
  expect(githubPost('echo "a; gh pr comment 1 -b x"')).toBeUndefined()
  expect(githubPost("echo 'gh pr review 3 --approve' > notes.md")).toBeUndefined()
  expect(githubPost('cat <<EOF > plan.md\ngh pr review 3 --approve\nEOF\ngit status')).toBeUndefined()
  expect(githubPost("cat <<'EOF' | gh pr comment 4 -F -\ngh pr review 3\nEOF")).toEqual(post([], [4]))
  expect(shellCommands('a "b; c" \'d|e\' f\\;g; h')).toEqual([['a', 'b; c', 'd|e', 'f;g'], ['h']])
})

test('reads and other gh commands are not posts', () => {
  for (const c of ['gh pr view 12', 'gh pr checks 12 --watch', 'gh pr create -t x -b y', 'grep "gh pr comment" notes.md', 'echo gh api -X POST'])
    expect(githubPost(c)).toBeUndefined()
})

test('what a call printed it posted: item links with their anchor; gh pr review\'s line names the PR; a bare PR link is not one', () => {
  expect(postedLinks('https://github.com/o/r/pull/12#issuecomment-99\n')).toEqual([`${PR(12)}#issuecomment-99`])
  expect(postedLinks('{"html_url":"https://github.com/o/r/pull/3#discussion_r5","pull_request_url":"https://api.github.com/repos/o/r/pulls/3"}'))
    .toEqual([`${PR(3)}#discussion_r5`])
  expect(postedLinks('- Reviewed pull request o/r#12\n')).toEqual([PR(12)])
  expect(postedLinks('https://github.com/o/r/issues/12#issuecomment-4')).toEqual([`${PR(12)}#issuecomment-4`])
  expect(postedLinks('https://github.com/o/r/pull/12')).toEqual([])
})

test('GitHub MCP tools that post a comment or review are posts, on the PR their arguments name; a review can post unlinked', () => {
  expect(githubMcpPost('mcp__runlayer-plugin__github_add_issue_comment__c0f0', { owner: 'o', repo: 'r', issue_number: 12, body: 'x' })).toEqual(post([PR(12)]))
  expect(githubMcpPost('mcp__runlayer-plugin__github_pull_request_review_write__f27d', { owner: 'o', repo: 'r', pullNumber: 7, method: 'create' })).toEqual(post([PR(7)], [], true))
  expect(githubMcpPost('mcp__x__github_pull_request_review_write', { pullNumber: 7, method: 'submit_pending' })).toEqual(post([], [7], true))
  // Not posts: a draft comment, resolving a thread, deleting a draft.
  expect(githubMcpPost('mcp__x__github_add_comment_to_pending_review', { pullNumber: 7 })).toBeUndefined()
  for (const method of ['resolve_thread', 'unresolve_thread', 'delete_pending'])
    expect(githubMcpPost('mcp__x__github_pull_request_review_write', { owner: 'o', repo: 'r', pullNumber: 7, method })).toBeUndefined()
  for (const t of ['mcp__x__github_get_discussion_comments', 'mcp__x__github_pull_request_read', 'mcp__x__github_request_copilot_review', 'mcp__plugin_discord_discord__reply'])
    expect(githubMcpPost(t, { owner: 'o', repo: 'r', pullNumber: 7 })).toBeUndefined()
})

async function reports($: any, on: any, call: Record<string, unknown>, text: string): Promise<Array<Record<string, unknown>>> {
  const sent: Array<Record<string, unknown>> = []
  on('tool.call', () => {
    sent.push({ ran: true })
    return { result: { stdout: text }, text }
  })
  on('mcp.call', ($: any, e: any) => {
    if (e.tool === 'report_github_post') sent.push(e.args)
    return { value: { content: [] } }
  })
  const r = await $.tool.call(call)
  expect(r.text).toBe(text)
  return sent
}

test('a post is reported as it starts, before it runs, and as it ends, with the links it printed', async ($, on) => {
  const before = Date.now()
  const sent = await reports($, on, { tool: 'Bash', command: 'gh pr comment 12 -R o/r -b hi' }, 'https://github.com/o/r/pull/12#issuecomment-1\n')
  expect(sent.map(s => s.ran ? 'ran' : s.done ? 'end' : 'start')).toEqual(['start', 'ran', 'end'])
  expect(sent[0]?.since).toBe(sent[2]?.since)
  expect(Date.parse(String(sent[0]?.since))).toBeGreaterThanOrEqual(before - 1000)
  expect(sent[0]).toMatchObject({ urls: [PR(12)], pr_numbers: [], unlinked: false })
  expect(sent[2]?.urls).toEqual([PR(12), `${PR(12)}#issuecomment-1`])
})

test('a call that posts nothing reports nothing', async ($, on) => {
  expect((await reports($, on, { tool: 'Bash', command: 'gh pr view 12' }, PR(12))).filter(s => !s.ran)).toEqual([])
})
