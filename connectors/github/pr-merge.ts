// One PR as the web app's Merge button reads it, and the merge itself. GraphQL: review threads are only there.

import { loadGhToken } from './gh-api.js'
import type { PrFacts } from '../../shared/web-api.js'

/** One GraphQL call, as GitHub answers it. Throws when there is no answer to read. */
export type Gql = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: { message: string }[] }>

export const githubGql: Gql = async (query, variables) => {
  const token = loadGhToken()
  if (!token) throw new Error('hydra has no GitHub login (`gh auth login`)')
  const res = await fetch('https://api.github.com/graphql', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  return await res.json() as Awaited<ReturnType<Gql>>
}

// ponytail: the first 100 threads and checks; past that, `failed` still comes from GitHub's own sum of the checks.
export const READ = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){viewerDefaultMergeMethod defaultBranchRef{name} pullRequest(number:$n){
  id title body state isDraft mergeable headRefOid baseRefName additions deletions changedFiles reviewThreads(first:100){nodes{isResolved}}
  commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){nodes{... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}`
export const MERGE = 'mutation($id:ID!,$sha:GitObjectID!,$method:PullRequestMergeMethod!){mergePullRequest(input:{pullRequestId:$id,expectedHeadOid:$sha,mergeMethod:$method}){pullRequest{state}}}'

type Check = { name?: string; context?: string; status?: string; conclusion?: string | null; state?: string }
type Raw = { viewerDefaultMergeMethod: string; defaultBranchRef: { name: string } | null; pullRequest: null | {
  id: string; title: string; body: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; isDraft: boolean; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; headRefOid: string; baseRefName: string
  additions: number; deletions: number; changedFiles: number; reviewThreads: { nodes: { isResolved: boolean }[] }
  commits: { nodes: { commit: { statusCheckRollup: null | { state: string; contexts: { nodes: Check[] } } } }[] }
} }

const checkState = (c: Check): 'passed' | 'running' | 'failed' => {
  const said = c.conclusion ?? c.state ?? c.status ?? ''
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(said) ? 'passed' : ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(said) ? 'failed' : 'running'
}

/** `url` is a PR's address on github.com. `id` and `method` are what `merge` takes. */
export async function readPr(url: string, gql: Gql): Promise<{ facts: PrFacts; id: string; method: string }> {
  const [, owner, repo, n] = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url)!
  const res = await gql(READ, { owner, repo, n: Number(n) })
  const found = (res.data as { repository?: Raw } | undefined)?.repository
  const pr = found?.pullRequest
  if (!pr) throw new Error(res.errors?.[0]?.message ?? 'GitHub has no such PR')
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup
  return {
    id: pr.id,
    method: found.viewerDefaultMergeMethod,
    facts: {
      url: `https://github.com/${owner}/${repo}/pull/${n}`, repo: `${owner}/${repo}`, number: Number(n),
      title: pr.title, sha: pr.headRefOid, base: pr.baseRefName, mainBranch: found.defaultBranchRef?.name ?? pr.baseRefName, state: pr.state, draft: pr.isDraft, conflict: pr.mergeable === 'UNKNOWN' ? undefined : pr.mergeable === 'CONFLICTING',
      checks: (rollup?.contexts.nodes ?? []).map(c => ({ name: c.name ?? c.context ?? 'a check', state: checkState(c) })),
      failed: rollup?.state === 'FAILURE' || rollup?.state === 'ERROR',
      open: pr.reviewThreads.nodes.filter(t => !t.isResolved).length,
      additions: pr.additions, deletions: pr.deletions, files: pr.changedFiles,
      about: pr.body.replace(/<!--[\s\S]*?-->/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 4).join('\n').slice(0, 400),
    },
  }
}

/** Merges only while the head is still `sha`. A string: GitHub's own refusal. Throws when there is no answer, and it may have merged. */
export async function mergePr(id: string, sha: string, method: string, gql: Gql): Promise<string | undefined> {
  return (await gql(MERGE, { id, sha, method })).errors?.[0]?.message
}
