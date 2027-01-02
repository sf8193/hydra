// The sessions being killed right now, by id: from the kill's first step until its deferred stop is over (app/lifecycle/kill.ts, which writes it).
export const killsInProgress = new Set<string>()
