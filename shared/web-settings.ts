// What the page's settings screen is told, and the two things it can change. Who may come in is told, and has no request.

/** The models that can be started here, by engine. */
export type ModelChoices = { engine: string; models: string[] }[]
/** GET /api/settings */
export type SettingsResponse = {
  /** The other hydras the page shows (`[gateways.web] hydras`). */
  computers: { name: string; address: string }[]
  /** They differ from what this run built the page with. */
  restartNeeded: boolean
  /** This machine's own address, and who may come in: shown, never changed from the page. */
  here?: string; devices: readonly string[]; login?: string
  /** The name and icon (`iconVersion`: empty for the built-in mark) the app shows for this hydra. Absent from a hydra that predates them. */
  look?: { name: string; iconVersion: string }
  /** What a spawn that names no model starts on. */
  model: { now: string; choices: ModelChoices }
  /** The commit this run started from, when it started (ms), and whether the background check is loaded. */
  version?: string; since: number; watched: boolean
}
/** POST /api/settings/model takes `{ model }`, one of `model.choices`.
 * POST /api/settings/look takes `{ name?, icon? }`: a name, and a PNG as base64; `null` puts the default back. Answered with `{}` or `{ error }`.
 * POST /api/settings/computers, answered with `{}` or `{ error }`. */
export type ComputersRequest = { add: { name: string; address: string } } | { remove: string }
