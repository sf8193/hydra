// `hydra host <op>`: the far side of an SSH host call (infra/host/ssh-host.ts). Reads one request (shared/host-wire.ts) from stdin, runs it on this
// machine's host and prints the answer line. It runs only the ops the table below names, each on `hosts.local`, and never a shell string from the request.
// Exit: 0 answered; 2 the request is refused (nothing ran); 1 the op threw (a failed tmux call, a bug), its message on stderr.

import { hostname } from 'os'
import { STATE_DIR } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { decodeRequest, encodeResponse, isWireOp, snapshotToWire, type WireArgs, type WireOp, type WireValue } from '../shared/host-wire.js'

const host = hosts.local

/** One handler per op, each typed to the op's answer: a handler returning another op's answer does not compile. */
const handlers: { [K in WireOp]: (args: WireArgs[K]) => Promise<WireValue[K]> } = {
  snapshot: async () => snapshotToWire(await host.snapshot(), { hostname: hostname(), stateDir: STATE_DIR }),
  start: args => host.start(args),
  stop: args => host.stop(args.tmuxName),
  screen: args => host.screen(args.target, args.opts),
  interact: async args => { await host.interact(args.target, args.action); return null },
  worktree: args => host.worktree(args),
  put: args => host.put(args),
  pull: args => host.pull(args),
  task: args => host.runTask(args),
}

export async function hostCommand(argv: string[], readStdin: () => Promise<string> = () => Bun.stdin.text()): Promise<number> {
  const op = argv[0]
  if (argv.length !== 1 || op === undefined || !isWireOp(op)) {
    process.stderr.write(`hydra host: unknown op "${argv.join(' ')}"\n`)
    return 2
  }
  const decoded = decodeRequest(await readStdin())
  if (!decoded.ok) {
    process.stderr.write(`hydra host: ${decoded.reason}\n`)
    return 2
  }
  const { request } = decoded
  if (request.op !== op) {
    process.stderr.write(`hydra host: request is for ${request.op}, not ${op}\n`)
    return 2
  }
  try {
    // The one cast: `request.op === op`, so `request.args` is the argument `handlers[op]` takes.
    const value = await (handlers[op] as (args: typeof request.args) => Promise<WireValue[WireOp]>)(request.args)
    // The caller exits right after this returns: an exit before a pipe drains cuts a large answer at the pipe's buffer.
    await new Promise<void>(done => process.stdout.write(`${encodeResponse(op, value)}\n`, () => done()))
    return 0
  } catch (err) {
    // The failed tmux call's message names its argv, which holds the launch command (tokens), and stderr crosses the link.
    const message = err instanceof Error ? err.message : String(err)
    const command = op === 'start' ? (request.args as WireArgs['start']).command : ''
    const redacted = command ? message.split(command).join('<launch command>') : message
    process.stderr.write(`hydra host ${op}: ${redacted}\n`)
    return 1
  }
}
