import { utcClock, type GatewayProfile } from './profile.js'

// postsReactions: false: the Slack gateway's `react` is a no-op (a bot's reaction pushes a notification). Reactions people post are heard regardless, and are hydra.toml's `reactions`.
export const slack: GatewayProfile = {
  label: 'Slack', channelNames: true, perAppDms: true, previewsWrappedLinks: true,
  postsReactions: false,
  // A `primary` button is green.
  colorsButtons: true,
  isDmId: id => id.startsWith('D'),
  // Slack draws `<!date^…^{time}|…>` as a clock time; the text after `|` is its fallback.
  clockTime: at => `<!date^${Math.floor(at.getTime() / 1000)}^{time}|${utcClock(at)}>`,
}
