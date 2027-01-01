// engines/boot.ts
//
// Load-time liveness of a persisted record. All engines run directly in tmux, so tmux decides.

export function classifyPersisted(_info: unknown, tmuxAlive: boolean): 'live' | 'dead' {
  return tmuxAlive ? 'live' : 'dead'
}
