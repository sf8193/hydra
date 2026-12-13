// Default names `hydra init` offers for a new Slack bot: small sci-fi creatures, so two people in one workspace rarely draw the same.
// None may be a session name (shared/session-catalog.ts): a bot called "ember" beside a session called "ember" would confuse.

export const BOT_NAMES: readonly string[] = [
  'Nibble', 'Widget', 'Gizmo', 'Sprocket', 'Blip', 'Bleep', 'Quark', 'Muon', 'Gluon', 'Lepton',
  'Photon', 'Neutrino', 'Tachyon', 'Boson', 'Warp', 'Glitch', 'Gremlin', 'Golem', 'Clank', 'Cog',
  'Zorb', 'Plink', 'Ping', 'Zeep', 'Fizz', 'Whirr', 'Beep', 'Boop', 'Cosmo',
  'Astro', 'Lunar', 'Xeno', 'Zephyr', 'Flux', 'Vega', 'Nimbus', 'Servo', 'Ion',
]

export function randomBotName(rand: () => number = Math.random): string {
  return BOT_NAMES[Math.floor(rand() * BOT_NAMES.length)]
}
