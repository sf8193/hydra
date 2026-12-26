import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { TEST_STATE_DIR } from '../../test-setup.js'

function run(...args: string[]): string {
  const r = Bun.spawnSync(args, { stdout: 'pipe', stderr: 'pipe', env: { ...process.env } })
  const out = r.stdout.toString().trim()
  if (r.exitCode !== 0) {
    throw new Error(`${args.join(' ')} exited ${r.exitCode}: ${r.stderr.toString().trim() || out}`)
  }
  return out
}

export const git = (cwd: string, ...args: string[]): string => run('git', '-C', cwd, ...args)

export const gitInit = (dir: string, ...args: string[]): string => run('git', 'init', '-q', ...args, dir)

export const gitCommit = (cwd: string, message: string, ...args: string[]): string =>
  git(cwd, 'commit', '-q', '-m', message, ...args)

let originTemplate: { remote: string; repo: string } | undefined

/**
 * Copies a memoized bare origin + main repo (one empty commit pushed to origin) into `base`.
 * Avoids repeating 5 `git` subprocess spawns per test while keeping every test's repo isolated.
 */
export function copyRepoWithOrigin(base: string, repoName = 'repo', remoteName = 'remote.git'): string {
  if (!originTemplate) {
    const tpl = mkdtempSync(join(TEST_STATE_DIR, 'git-origin-tpl-'))
    const remote = join(tpl, 'remote.git'), repo = join(tpl, 'repo')
    gitInit(remote, '--bare')
    gitInit(repo, '-b', 'main')
    gitCommit(repo, 'init', '--allow-empty')
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    originTemplate = { remote, repo }
  }
  const remote = join(base, remoteName), repo = join(base, repoName)
  cpSync(originTemplate.remote, remote, { recursive: true })
  cpSync(originTemplate.repo, repo, { recursive: true })
  const cfgPath = join(repo, '.git', 'config')
  writeFileSync(cfgPath, readFileSync(cfgPath, 'utf8').replace(originTemplate.remote, remote))
  return repo
}

export function fixtureRoot(prefix: string): { path: string; cleanup: () => void } {
  const path = mkdtempSync(join(TEST_STATE_DIR, `${prefix}-`))
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) }
}
