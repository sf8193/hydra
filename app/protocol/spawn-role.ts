import { registry } from '../../sessions/registry.js'
import type { ProviderId } from '../../engines/engine-adapter.js'
import type { Modifier, SeedModifier } from '../../protocols/modifiers.js'
import { runnerLifecycle, type ProtocolRun } from './state.js'
import { registerParticipant } from './tools.js'

// Start one non-owner role's session in the run's thread, seeded from the
// protocol (plus any seed modifiers aimed at that role), and register it.
export async function spawnRole(run: ProtocolRun, role: string, params: Record<string, unknown>): Promise<void> {
  const ctx = {
    name: '', // filled after spawn
    sessionId: '',
    threadId: run.threadId,
    rounds: run.rounds,
    ...params,
  }

  const model = (params.model as string) ?? undefined
  const engine = (params.engine as ProviderId | undefined) ?? undefined
  const result = await runnerLifecycle.doSpawnSession(`${run.protocol.display} ${run.protocol.roles[role]} (${run.rounds} rounds)`, undefined, undefined, {
    trigger: run.protocol.name,
    joinThread: run.threadId,
    sessionType: 'thread_guest',
    model,
    inheritedLabel: registry.get(run.ownerSessionId)?.label,
    ...(engine && { engine }),
    promptBuilder: (sessionId, tmuxName) => {
      let seed = run.protocol.seed(role, { ...ctx, name: tmuxName, sessionId, protocol: run.protocol }) ?? `You are ${tmuxName}, the ${role}.`
      const seedMods = ((run.params.modifiers as Modifier[] | undefined) ?? [])
        .filter((m): m is SeedModifier => m.type === 'seed' && m.target === role)
      for (const mod of seedMods) {
        seed += `\n\n---\n**+${mod.name}:**\n${mod.instructions}`
      }
      return seed
    },
  })

  registerParticipant(run, role, result.sessionId)
}
