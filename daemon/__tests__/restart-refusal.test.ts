// `restart` typed in chat must not promise "back in a moment" when the build on disk would refuse to start: the background
// `hydra restart` prints its refusal to /dev/null. The check runs that build's own `restart --dry-run`, off the gateway's event loop,
// and the operator is told in chat.
import { afterEach, expect, spyOn, test } from 'bun:test'
import * as childProcess from 'child_process'
import { gateway } from '../../infra/config.js'
import { handleRestartIntercept, restartInBackground } from '../../app/commands/global.js'
import { pathWithBun } from '../../cli/helpers.js'

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore() })

const refuse = (stderr: string, message = 'exit 1') => {
  const sent: string[] = []
  const commands: string[][] = [], paths: (string | undefined)[] = []
  spies.push(spyOn(gateway, 'send').mockImplementation((async (_c: string, text: string) => { sent.push(text); return { id: 'x' } }) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(spyOn(childProcess, 'execFile').mockImplementation(((_file: string, args: string[], opts: { env: NodeJS.ProcessEnv }, cb: Function) => {
    commands.push(args); paths.push(opts.env.PATH)
    cb(new Error(message), '', Buffer.from(stderr))
  }) as any))
  return { sent, commands, paths }
}
const restart = () => handleRestartIntercept({ id: 'm1', channelId: 'c1', content: 'restart', isDM: true } as any)

test('when the dry run refuses, restart says why in chat and starts nothing', async () => {
  const { sent, commands, paths } = refuse("error: the daemon would be refusing to start: access.json still holds channels. Run 'hydra migrate'.\n")
  await restart()
  expect(commands).toHaveLength(1)
  expect(commands[0]).toContain('--dry-run')
  expect(paths[0]).toBe(process.env.PATH)   // asked with what the restart itself would run with
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Not restarting')
  expect(sent[0]).toContain("Run 'hydra migrate'")
})

test('a dry run that timed out (no stderr) still gives a reason, and a long crash is cut to fit a chat message', async () => {
  const a = refuse('', 'Command timed out')
  await restart()
  expect(a.sent[0]).toContain('Command timed out')
  for (const s of spies.splice(0)) s.mockRestore()
  const b = refuse('x'.repeat(5000))
  await restart()
  expect(b.sent[0].length).toBeLessThan(1700)
})

// Guards: sessions started after a restart from chat or Settings running another checkout's `hydra`, since the folder first on the daemon's PATH
// was gone; and a PATH that grows at each such restart until tmux refuses the command it is in, with the old daemon already stopped.
test('a restart keeps the PATH the daemon was started with, however often', () => {
  const was = process.env.PATH
  let env: NodeJS.ProcessEnv = {}
  spies.push(spyOn(childProcess, 'execSync').mockImplementation(((_command: string, opts: { env: NodeJS.ProcessEnv }) => { env = opts.env; return '' }) as any))
  try {
    process.env.PATH = '/own/bin:/pinned/bin:/usr/bin'
    const paths = [1, 2, 3].map(() => {
      restartInBackground()
      process.env.PATH = pathWithBun('/pinned/bin/bun')
      expect(env.PATH).toContain('/own/bin')
      const started = process.env.PATH
      process.env.PATH = `/repo/node_modules/.bin:/node_modules/.bin:${started}`   // as `bun run` starts it
      return started
    })
    expect(paths[0]).toBe('/pinned/bin:/own/bin:/usr/bin')
    expect(paths[2]).toBe(paths[1]!)
  } finally { process.env.PATH = was }
})
