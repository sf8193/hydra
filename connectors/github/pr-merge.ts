// One PR as the web app's Merge button reads it, and the merge itself. GraphQL: review threads are only there.

import { loadGhToken } from './gh-api.js'
import { FAILED_CONCLUSIONS } from './pr-checks.js'
import { nowMs } from '../../shared/clock.js'
import { parsePrUrl } from '../../shared/pr-url.js'
import type { PrFacts } from '../../shared/web-api.js'

/** One GraphQL call, as GitHub answers it. Throws when there is no answer to read. */
export type Gql = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: { message: string; type?: string; path?: (string | number)[] }[] }>

export const githubGql: Gql = async (query, variables) => {
  const token = loadGhToken()
  if (!token) throw new Error('hydra has no GitHub login (`gh auth login`)')
  const res = await fetch('https://api.github.com/graphql', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  return await res.json() as Awaited<ReturnType<Gql>>
}

// ponytail: the first 100 threads and checks; past that the card says so.
export const READ = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){viewerDefaultMergeMethod defaultBranchRef{name} pullRequest(number:$n){
  id title body state isDraft mergeable headRefOid baseRefName additions deletions changedFiles reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}
  commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage} nodes{... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}`
export const MERGE = 'mutation($id:ID!,$sha:GitObjectID!,$method:PullRequestMergeMethod!){mergePullRequest(input:{pullRequestId:$id,expectedHeadOid:$sha,mergeMethod:$method}){pullRequest{state}}}'

type Check = { name?: string; context?: string; status?: string; conclusion?: string | null; state?: string }
type Raw = { viewerDefaultMergeMethod: string; defaultBranchRef: { name: string } | null; pullRequest: null | {
  id: string; title: string; body: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; isDraft: boolean; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; headRefOid: string; baseRefName: string
  additions: number; deletions: number; changedFiles: number; reviewThreads: { pageInfo?: { hasNextPage: boolean }; nodes: { isResolved: boolean }[] }
  commits: { nodes: { commit: { statusCheckRollup: null | { state: string; contexts: { pageInfo?: { hasNextPage: boolean }; nodes: (Check | null)[] } } } }[] }
} }

const checkState = (c: Check): 'passed' | 'running' | 'failed' => {
  const said = c.conclusion ?? c.state ?? c.status ?? ''
  // A check run's conclusion, else a commit status's state, which also says `error`.
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(said) ? 'passed' : FAILED_CONCLUSIONS.has(said.toLowerCase()) || said === 'ERROR' || said === 'STALE' ? 'failed' : 'running'
}

/** The first lines of a description, as markdown: up to 4 with words in them and 400 characters. */
function opening(body: string): string {
  const lines = body.replace(/<!--[\s\S]*?-->/g, '').trim().split('\n').map(l => l.trimEnd())
  let seen = 0
  const end = lines.findIndex(l => l && ++seen > 4)
  const text = lines.slice(0, end < 0 ? undefined : end).join('\n').trim()
  // Cut between words: half an address would still be a link, to somewhere else.
  return text.length <= 400 ? text : `${text.slice(0, 401).replace(/\s*\S*$/, '')} …`
}

/** `url` is a PR's address on github.com. `id` and `method` are what `merge` takes. */
export async function readPr(url: string, gql: Gql): Promise<{ facts: PrFacts; id: string; method: string }> {
  const { owner, repo, prNumber: n } = parsePrUrl(url)!
  const at = nowMs()
  const res = await gql(READ, { owner, repo, n })
  const found = (res.data as { repository?: Raw } | undefined)?.repository
  const pr = found?.pullRequest
  if (!pr) throw new Error(res.errors?.[0]?.message ?? 'GitHub has no such PR')
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup
  const checks = (rollup?.contexts.nodes ?? []).flatMap(c => c ? [{ name: c.name ?? c.context ?? 'a check', state: checkState(c) }] : [])
  const unread = rollup?.contexts.pageInfo?.hasNextPage || res.errors?.some(e => e.path?.includes('statusCheckRollup'))
  return {
    id: pr.id,
    method: found.viewerDefaultMergeMethod,
    facts: {
      url: `https://github.com/${owner}/${repo}/pull/${n}`, repo: `${owner}/${repo}`, number: n,
      title: pr.title, sha: pr.headRefOid, base: pr.baseRefName, mainBranch: found.defaultBranchRef?.name ?? pr.baseRefName, state: pr.state, draft: pr.isDraft, conflict: pr.mergeable === 'UNKNOWN' ? undefined : pr.mergeable === 'CONFLICTING',
      // GitHub's own sum too: it counts the checks past those listed.
      checks, failed: rollup?.state === 'FAILURE' || rollup?.state === 'ERROR' || checks.some(c => c.state === 'failed'),
      open: pr.reviewThreads.nodes.filter(t => !t.isResolved).length,
      ...(pr.reviewThreads.pageInfo?.hasNextPage && { moreThreads: true as const }),
      ...(unread && { checksUnread: true as const }),
      additions: pr.additions, deletions: pr.deletions, files: pr.changedFiles,
      about: opening(pr.body), at,
    },
  }
}

/** The error types that say GitHub turned the call down. Any other, its own timeout among them, leaves it unknown whether it merged. */
const REFUSED = new Set(['UNPROCESSABLE', 'FORBIDDEN', 'NOT_FOUND', 'INSUFFICIENT_SCOPES'])

/** Merges only while the head is still `sha`. A string: GitHub's own refusal. Throws when there is no such answer, and it may have merged. */
export async function mergePr(id: string, sha: string, method: string, gql: Gql): Promise<string | undefined> {
  const error = (await gql(MERGE, { id, sha, method })).errors?.[0]
  if (error && !REFUSED.has(error.type ?? '')) throw new Error(error.message)
  return error?.message
}
