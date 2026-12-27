import { utcClock, type GatewayProfile } from './profile.js'

// postsReactions: false: the Slack gateway's `react` is a no-op (a bot's reaction pushes a notification). Reactions people post are heard regardless, and are hydra.toml's `reactions`.
export const slack: GatewayProfile = {
  label: 'Slack', channelNames: true, perAppDms: true, previewsWrappedLinks: true,
  postsReactions: false,
  // Slack has no silent post: every new message in a thread notifies its followers, an edit notifies nobody.
  closingStatus: 'edit',
  reactionsInThreads: false,
  maxButtonLabel: 75, // a button's plain_text limit
  isDmId: id => id.startsWith('D'),
  // Slack draws `<!date^…^{time}|…>` as a clock time; the text after `|` is its fallback.
  clockTime: at => `<!date^${Math.floor(at.getTime() / 1000)}^{time}|${utcClock(at)}>`,
  // `{ago}` is drawn as "2 minutes ago" and kept current.
  relativeTime: at => `<!date^${Math.floor(at.getTime() / 1000)}^{ago}|${utcClock(at)}>`,
}
