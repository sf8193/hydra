// Stage 3 of doSpawnSession, split into read-only policy/workdir validation (runs before attachment uploads,
// dead-occupant replacement, and worktree creation) and mutating workspace preparation (trust + git worktree).

import { existsSync } from 'fs'
import { browserProfileProblem, managedMcpNameClashes, unreadableWorkdir } from '../../config/write-confinement.js'
import { workdirRestrictionIssues } from '../../config/restricted-workdir.js'
import { ENV_FILE } from '../../infra/config.js'
import { hosts } from '../../infra/host/pool.js'
import { currentHydraConfig, hydraLoadEnv } from '../../infra/hydra-config.js'
import type { SessionWorktree, SpawnOpts } from '../../sessions/registry.js'
import type { HostName } from '../../shared/host-protocol.js'
import { remedy } from '../../shared/launch-policy.js'
import { capturedSpawnVars } from '../../shared/spawn-env.js'
import { missingTokenRefusal, verifyBackoff } from '../restricted.js'
import { pathResolverFor, worktreeClaimsFor } from '../session-worktrees.js'
import { preApproveClaudeTrust } from './channel.js'
import { lastVerifyRefusal, refuseStart, type RestrictedPolicy, type WriteConfinedPolicy } from './spawn-stages.js'

export type WorkspaceParams = {
  threadId: string
  tmuxName: string
  sessionName: string
  continuing: boolean
  worktreeTarget?: string
  reuseWorktree?: SessionWorktree
  initialLaunchCwd?: string
  host?: HostName
  restrictedPolicy?: RestrictedPolicy
  writeConfinedPolicy?: WriteConfinedPolicy
  opts: SpawnOpts | undefined
}

export type ValidatedWorkspace = {
  host: HostName
  isLocal: boolean
  spawnCwd: string
  launchCwd?: string
  trustDirs: Array<{ path: string; label: string }>
}

/** Read-only Stage-3 validation: runs before any attachment upload, dead-occupant kill, or worktree creation. */
export async function validatePolicyWorkspace(params: WorkspaceParams): Promise<ValidatedWorkspace> {
  const { threadId, sessionName, continuing, worktreeTarget, reuseWorktree, restrictedPolicy, writeConfinedPolicy } = params
  const host = params.host ?? hosts.localName
  const isLocal = host === hosts.localName
  const spawnCwd = process.env.SPAWN_CWD ?? ''
  if (isLocal && !spawnCwd) throw new Error('SPAWN_CWD env var is required -- set it to the working directory for spawned sessions')

  let launchCwd = continuing ? params.initialLaunchCwd : undefined
  const trustDirs: Array<{ path: string; label: string }> = []

  if (restrictedPolicy) {
    const refuse = (why: string): Promise<never> => refuseStart(threadId, why)
    const lastStop = lastVerifyRefusal(restrictedPolicy.specialist, threadId, sessionName)
    if (lastStop && verifyBackoff.now() - lastStop.at < verifyBackoff.ms) await refuse(`specialist ${restrictedPolicy.specialist}: its last start was stopped ${Math.round((verifyBackoff.now() - lastStop.at) / 1000)}s ago and hydra waits ${verifyBackoff.ms / 1000}s before starting it again, so one message does not relaunch it each time (${lastStop.why}). Send another message after that. If this repeats, the cause is in Claude Code's setup or its debug file, not in hydra.toml.`)
    if (worktreeTarget || reuseWorktree) await refuse(`specialist ${restrictedPolicy.specialist} runs only in its workdir ${restrictedPolicy.workdir}: a restricted session never gets a git worktree: start it without one`)
    if (!existsSync(restrictedPolicy.workdir)) await refuse(`specialist ${restrictedPolicy.specialist}: its workdir ${restrictedPolicy.workdir} does not exist, so no restricted session starts: create it (or change workdir in hydra.toml). ${remedy(sessionName)}`)
    const why = workdirRestrictionIssues(hydraLoadEnv(), restrictedPolicy.workdir, currentHydraConfig().offLimits ?? [])
    if (why.length) await refuse(`specialist ${restrictedPolicy.specialist}: its workdir no longer passes the checks hydra.toml was loaded with, so no restricted session starts: ${why.join('; ')}. ${remedy(sessionName)}`)
    const noToken = missingTokenRefusal(restrictedPolicy, ENV_FILE, sessionName, process.env, capturedSpawnVars())
    if (noToken) await refuse(noToken)
    launchCwd = restrictedPolicy.workdir
    trustDirs.push({ path: restrictedPolicy.workdir, label: `workdir ${restrictedPolicy.workdir}` })
  }
  if (writeConfinedPolicy) {
    const w = writeConfinedPolicy.canOnlyWriteTo
    const refuse = (why: string): Promise<never> => refuseStart(threadId, why)
    const lastStop = lastVerifyRefusal(writeConfinedPolicy.specialist, threadId, sessionName)
    if (lastStop && verifyBackoff.now() - lastStop.at < verifyBackoff.ms) await refuse(`specialist ${writeConfinedPolicy.specialist}: its last start was stopped ${Math.round((verifyBackoff.now() - lastStop.at) / 1000)}s ago and hydra waits ${verifyBackoff.ms / 1000}s before starting it again (${lastStop.why}). Send another message after that.`)
    if (worktreeTarget || reuseWorktree) await refuse(`specialist ${writeConfinedPolicy.specialist} can only write in its workdir ${w.workdir}: it never gets a git worktree: start it without one`)
    if (!existsSync(w.workdir)) await refuse(`specialist ${writeConfinedPolicy.specialist}: its workdir ${w.workdir} does not exist, so no session starts: create it (or change workdir in hydra.toml). ${remedy(sessionName)}`)
    const inside = unreadableWorkdir(w.workdir, w.cannotRead, hydraLoadEnv().realpath)
    if (inside) await refuse(`specialist ${writeConfinedPolicy.specialist}: its workdir ${w.workdir} is, or now holds, ${inside}, which the layer denies reading, so it could not read its own folder and no session starts. ${remedy(sessionName)}`)
    const probe = managedMcpNameClashes(hydraLoadEnv(), w.servers.map(x => x.name))
    if (probe.clashes.length) await refuse(`specialist ${writeConfinedPolicy.specialist}: ${probe.clashes.map(c => `${c.file} already declares an MCP server named ${c.name}`).join('; ')}; Claude Code's own text says a managed MCP config's servers are admitted without listing them (not shown live), so that one could run in place of the server hydra starts, and no session starts: rename it in hydra.toml. ${remedy(sessionName)}`)
    if (probe.unreadable.length) await refuse(`specialist ${writeConfinedPolicy.specialist}: ${probe.unreadable.map(u => u.why).join('; ')}, so hydra cannot tell whether it declares an MCP server named like a listed one (Claude Code's own text says a managed MCP config's servers are admitted without listing them (not shown live)), and no session starts: fix or remove the file. ${remedy(sessionName)}`)
    const profileWhy = w.browserProfile === undefined ? undefined : browserProfileProblem(w.workdir, w.browserProfile, hydraLoadEnv().realpath, w.cannotRead)
    if (profileWhy) await refuse(`specialist ${writeConfinedPolicy.specialist}: ${profileWhy}, so no session starts. ${remedy(sessionName)}`)
    const noToken = missingTokenRefusal({ specialist: writeConfinedPolicy.specialist, servers: w.servers }, ENV_FILE, sessionName, process.env, capturedSpawnVars())
    if (noToken) await refuse(noToken)
    launchCwd = w.workdir
    trustDirs.push({ path: w.workdir, label: `workdir ${w.workdir}` })
  }
  if (launchCwd && isLocal && !existsSync(launchCwd)) {
    throw new Error(`cannot fork: the source's launch directory ${launchCwd} no longer exists`)
  }
  if (!launchCwd && reuseWorktree && isLocal && !existsSync(reuseWorktree.path)) {
    throw new Error(`worktree ${reuseWorktree.path} unavailable at spawn (branch ${reuseWorktree.branch} preserved) — deferring recovery`)
  }
  return { host, isLocal, spawnCwd, launchCwd, trustDirs }
}

/** Mutating Stage-3 step: pre-approve Claude trust and create/adopt any git worktree. */
export async function prepareSpawnWorkspace(
  params: WorkspaceParams,
  checked?: ValidatedWorkspace,
): Promise<{ spawnCwd: string; effectiveCwd: string; launchCwd?: string; worktree?: SessionWorktree }> {
  const { tmuxName, worktreeTarget, reuseWorktree, opts } = params
  const valid = checked ?? await validatePolicyWorkspace(params)
  const { host, isLocal, spawnCwd, trustDirs } = valid
  let launchCwd = valid.launchCwd
  let worktree: SessionWorktree | undefined
  let effectiveCwd = spawnCwd

  for (const t of trustDirs) preApproveClaudeTrust([t.path], t.label)
  if (launchCwd) {
    effectiveCwd = launchCwd
    if (isLocal) preApproveClaudeTrust([launchCwd], 'launch dir')
    const resolvePath = pathResolverFor(host)
    if (reuseWorktree && (opts?.resumeFrom || resolvePath(launchCwd) === resolvePath(reuseWorktree.path) || resolvePath(launchCwd).startsWith(resolvePath(reuseWorktree.path) + '/'))) worktree = reuseWorktree
  } else if (reuseWorktree) {
    worktree = reuseWorktree
    effectiveCwd = reuseWorktree.path
    process.stderr.write(`daemon: spawn ${tmuxName}: reusing worktree ${worktree.path} (branch ${worktree.branch})\n`)
  } else if (worktreeTarget) {
    const wtRes = await hosts.of({ host }).worktree({
      kind: 'create',
      repoName: worktreeTarget,
      ...(host === hosts.localName && { spawnCwd }),
      branchName: opts?.worktreeBranchSuffix ? `wt/${tmuxName}-${opts.worktreeBranchSuffix}` : `wt/${tmuxName}`,
      dirSuffix: `${worktreeTarget}-${tmuxName}`,
      claims: worktreeClaimsFor(host),
    })
    if (!wtRes.ok) throw new Error(wtRes.reason)
    worktree = wtRes.worktree
    effectiveCwd = wtRes.worktree.path
  } else if (opts?.cwd) {
    effectiveCwd = opts.cwd
    launchCwd = opts.cwd
    if (isLocal) preApproveClaudeTrust([opts.cwd], `workdir ${opts.cwd}`)
  }

  return { spawnCwd, effectiveCwd, launchCwd, worktree }
}
