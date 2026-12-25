// What each chat platform's gateway needs before it can run, for the daemon that builds it and the commands that check it.

import type { ChatPlatform } from '../config/types.js'
import { isChatPlatform } from '../shared/gateways/index.js'
import { DISCORD_GATEWAY_TOKEN_ENV, DISCORD_HEALTH_URL, SLACK_GATEWAY_TOKEN_ENVS, SLACK_HEALTH_URL } from '../shared/constants.js'
import type { ChatGateway } from './gateway.js'
import { WebGateway } from './web.js'

export type GatewaySetup = {
  /** The variables its tokens are read from, the first one handed to `start`. `prefix`: how a real token begins. */
  tokens: readonly { env: string; prefix?: string }[]
  /** Answers while the platform's API can be reached; absent: there is no outside service. */
  healthUrl?: string
  /** `held`: the daemon's scrubbed variables, every one of `tokens` set. `stateFile`: a path under the state dir, or null when this process may not write there. */
  create(o: { held: Readonly<Record<string, string | undefined>>; heartbeatPath: string; stateFile: (name: string) => string | null }): Promise<ChatGateway>
}

export const GATEWAY_SETUP: Record<ChatPlatform, GatewaySetup> = {
  discord: {
    tokens: [{ env: DISCORD_GATEWAY_TOKEN_ENV }],
    healthUrl: DISCORD_HEALTH_URL,
    // Its heartbeat is GatewayHealth's: written only while the socket is connected, so a wedged transport goes stale for the watchdog.
    create: async ({ heartbeatPath, stateFile }) => new (await import('./discord.js')).DiscordGateway({ heartbeatPath, ledgerPath: stateFile('discord-seen.json') }),
  },
  slack: {
    tokens: [{ env: SLACK_GATEWAY_TOKEN_ENVS.bot, prefix: 'xoxb-' }, { env: SLACK_GATEWAY_TOKEN_ENVS.app, prefix: 'xapp-' }],
    healthUrl: SLACK_HEALTH_URL,
    create: async ({ held, heartbeatPath }) => new (await import('./slack.js')).SlackGateway(held[SLACK_GATEWAY_TOKEN_ENVS.app]!, { heartbeatPath }),
  },
  web: {
    tokens: [],
    create: async ({ heartbeatPath }) => new WebGateway(heartbeatPath),
  },
}

/** The setup for a platform as a command was given it; any other word is read as discord, the default. */
export const gatewaySetupOf = (platform: string): GatewaySetup => GATEWAY_SETUP[isChatPlatform(platform) ? platform : 'discord']
