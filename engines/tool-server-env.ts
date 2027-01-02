// What a launch tells codex-mcp-server.ts (Codex's and agy's tool server), which lists its tools without asking the daemon (bridge-tools.ts codexStaticTools).
import { drawsPlan } from '../infra/config.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import type { LaunchInput } from './engine-adapter.js'

/** `NAME=1` for each of them that is on. */
export const toolServerEnv = (input: Pick<LaunchInput, 'sessionType' | 'itemsApi'>): string[] =>
  [decisionsEnabled() && 'HYDRA_DECISIONS=1', drawsPlan(input) && 'HYDRA_PLAN=1', input.itemsApi && 'HYDRA_V5_API=1'].filter(v => typeof v === 'string')
