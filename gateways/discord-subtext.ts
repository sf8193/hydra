// Hydra's own small grey lines on Discord (a relay note, a reply's byline, a small hand-off feed): Discord's subtext, `-# `, which marks one line.

/** Text as Discord subtext: the marker applies per line. */
export function discordSubtext(text: string): string {
  return text.split('\n').map(l => `-# ${l}`).join('\n')
}
