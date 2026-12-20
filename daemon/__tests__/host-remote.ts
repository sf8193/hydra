// A "remote" machine for specs: `hydra host <op>` run as a child of this process, against a state dir of its own. No ssh, no second machine: the request
// is marshalled to stdin and the answer read from stdout exactly as SshHost does it, and the far side is a real LocalHost (on the suite's private tmux server).
import { join } from 'path'
import type { SshRun } from '../../infra/host/ssh-host.js'

const ROOT = join(import.meta.dir, '..', '..')

/** One `hydra host` run. The child gets this process's env (the private tmux server, the stubbed PATH) with its own state dir and a dummy platform token (config refuses to load without one; this process has already scrubbed its own), so it never touches the live one. */
export async function runHostCli(args: string[], stdin: string, stateDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HYDRA_STATE_DIR: stateDir, HYDRA_TEST_STATE_DIR: undefined, DISCORD_BOT_TOKEN: 'test-token' }
  const child = Bun.spawn([process.execPath, join(ROOT, 'cli', 'hydra.ts'), 'host', ...args], { cwd: ROOT, env, stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

/** The runner SshHost takes, with the far side local. `calls` records each argv the way ssh would have been given it. */
export const localRemote = (stateDir: string, calls: string[][] = []): SshRun => async (argv, stdin) => {
  calls.push(argv)
  const r = await runHostCli(argv.slice(2), stdin, stateDir)
  return { code: r.code, signal: null, stdout: r.stdout }
}
