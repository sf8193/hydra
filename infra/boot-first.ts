// The daemon's first import. It records the boot step `loading modules`, with this process's pid, before the rest of daemon.ts's
// module graph is evaluated: a daemon that freezes while its modules load (a file read parked in the kernel) has written neither
// daemon.pid nor a later step, and the watchdog (cli/watchdog-tick.ts beforeRestart) reads where it stopped from this.
// Work at import on purpose (CLAUDE.md, No work at import): an import runs before any statement of daemon.ts. Only when
// daemon.ts (or its build, daemon.js; infra/config.ts STATE_WRITABLE) is the entry point, so a test that imports it writes nothing.
import { homedir } from 'os'
import { basename, join } from 'path'
import { markBootStep } from './boot-step.js'

/** The state dir from the environment alone, before any module that loads the config. */
export const EARLY_STATE_DIR = process.env.HYDRA_STATE_DIR ?? join(homedir(), '.claude', 'channels', process.env.CHAT_PLATFORM ?? 'discord')

if (['daemon.ts', 'daemon.js'].includes(basename(Bun.main))) markBootStep(EARLY_STATE_DIR, 'loading modules')
