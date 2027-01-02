// Who wrote a Slack message. Slack names one `user` on a message a person typed and on one an app posted with that person's token, so the
// user alone does not say that the person wrote it.

/** What of a Slack message, read back or heard live, says how it was made. */
export type SlackAuthorship = { bot_id?: string; app_id?: string; bot_profile?: unknown; subtype?: string }

/** The subtypes a message a person typed can carry: none, a reply also sent to the channel, a post with files. A `/me` line is left out: an app posts the same one (`chat.meMessage`). */
export const HUMAN_SUBTYPES: ReadonlySet<string | undefined> = new Set([undefined, 'thread_broadcast', 'file_share'])

/** Whether an app posted it, as itself or under a person's account. Any one mark is enough: a post made with a person's token carries `app_id` alone. */
export const postedByApp = (m: SlackAuthorship): boolean => !!(m.bot_id || m.app_id || m.bot_profile)

/** Whether the person it names wrote it by hand: no app posted it, and it is not one of Slack's own notices (a new topic names who set it, and carries their text). */
export const writtenByHand = (m: SlackAuthorship): boolean => !postedByApp(m) && HUMAN_SUBTYPES.has(m.subtype)
