// What one chat platform is, as code outside its gateway needs to know it: its name for a person, whether a reaction is posted, how it draws a time, how its DMs and
// channels are addressed, and which links it previews. Each gateway keeps its own profile in its own file (shared/gateways/<platform>.ts); the table in shared/gateways/index.ts
// is the only place that names them all. A profile is plain data, so a pure module (the link-preview policy) can read it without importing a gateway.

export type GatewayProfile = {
  /** How a message or notice names the platform. */
  label: string
  /** Whether a conversation id is a DM's: Discord marks a DM with the id `dm`; Slack ids that start with `D` are DMs. */
  isDmId: (id: string) => boolean
  /** A channel is also addressed by `#name` in hydra.toml, as well as by its id (Discord channels are named by id only). */
  channelNames: boolean
  /** Every app has its own DM with a person (Slack apps); false: one bot, so one DM. */
  perAppDms: boolean
  /** A link wrapped to hold a preview back (`<url>`, or a markdown link's `(<url>)`) still shows one. Discord suppresses it. */
  previewsWrappedLinks: boolean
  /** Whether the `react` tool posts a real reaction (Discord) vs. a no-op (Slack). */
  postsReactions: boolean
  /**
   * Whether a person's reaction names the session thread it is in, so `[places]` `reactions` can deliver it to that thread's session (app/reaction-delivery.ts).
   * Discord: a thread is a channel. Slack's reaction event names the channel, never the thread; there the connector hears reactions, by conversation.
   */
  reactionsInThreads: boolean
  /**
   * The daemon's state dir, under the home folder, when it is not `.claude/channels/<platform>`. Web's is apart because a hydra checkout without
   * the web platform, running beside it, takes every folder in channels for a daemon it could mean, and then refuses to choose.
   */
  stateDir?: string
  /**
   * Its daemon is made to run beside another platform's: a command that names no platform means the other one, even while that is down.
   */
  besideAnother?: true
  /**
   * Hydra draws this platform's chats itself, from the engines' logs and its own records. So it keeps what only such a page reads: who sent each
   * message a session gets, what was asked and answered, the tickets, Slack threads and links beside a chat.
   */
  drawsChats?: true
  /** Slash-command skill that edits hydra.toml for this platform, if one exists. */
  accessSkill?: string
  /**
   * How `[threads] latest_status` shows a turn's closing words: 'chat', on a page hydra draws from the logs, which only the operator opens;
   * 'repost', one silent message posted again at the bottom, the one before deleted; 'edit', one message edited in place, where only an
   * edit is quiet (its first post notifies); 'none', the platform cannot show them.
   */
  closingStatus: 'chat' | 'repost' | 'edit' | 'none'
  /** The longest button label, in characters, the platform shows whole. */
  maxButtonLabel: number
  /** `at` as a clock time the platform draws in the reader's own timezone; without it a caller writes `utcClock(at)`. Stays true once the moment has passed. */
  clockTime?: (at: Date) => string
  /** `at` as text the platform keeps drawing as time passes ("2 minutes ago"), in a message edited later; without it a caller leaves the time out. */
  relativeTime?: (at: Date) => string
}

/** `at` written out as a clock time in UTC, `14:05 UTC`: where the platform cannot draw it in the reader's timezone, and in records. */
export function utcClock(at: Date): string {
  return `${at.toISOString().slice(11, 16)} UTC`
}
