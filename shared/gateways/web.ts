import type { GatewayProfile } from './profile.js'

/** A DM id's UUID version digit, which a thread's random UUID (4) never has. */
export const WEB_DM_DIGIT = '0'

export const web: GatewayProfile = {
  label: 'Web', channelNames: false, perAppDms: false, previewsWrappedLinks: false,
  postsReactions: false,
  closingStatus: 'chat',
  reactionsInThreads: false,
  maxButtonLabel: 80,
  stateDir: '.hydra-web',
  besideAnother: true,
  drawsChats: true,
  isDmId: id => id[18] === WEB_DM_DIGIT,
}
