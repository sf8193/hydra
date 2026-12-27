import type { GatewayProfile } from './profile.js'

/** The id Discord's link-preview places call a DM by: a DM has no channel id of its own to name it. */
export const DISCORD_DM_ID = 'dm'

export const discord: GatewayProfile = {
  label: 'Discord', channelNames: false, perAppDms: false, previewsWrappedLinks: false,
  postsReactions: true,
  closingStatus: 'repost',
  reactionsInThreads: true, accessSkill: '/hydra:access', maxButtonLabel: 80,
  isDmId: id => id === DISCORD_DM_ID,
  // The client draws `<t:…:t>` as a short clock time.
  clockTime: at => `<t:${Math.floor(at.getTime() / 1000)}:t>`,
  // `<t:…:R>`: the client keeps it current.
  relativeTime: at => `<t:${Math.floor(at.getTime() / 1000)}:R>`,
}
