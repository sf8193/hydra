import { HOME_STATUS_ACTION_PREFIX } from '../shared/constants.js'

/**
 * What both Slack Home tabs (the classic board and the new one) draw in: the Block Kit types, the escaping of plain text into mrkdwn, a link, and a status button.
 * One owner, so a fix to Slack escaping or to the button's confirm dialog is made once.
 */

/** The Block Kit the Home tab is drawn in. */
export type HomeTabPlainText = { type: 'plain_text'; text: string; emoji?: boolean }
export type HomeTabMrkdwnText = { type: 'mrkdwn'; text: string }
export type HomeTabButton = {
  type: 'button'
  action_id: string
  text: HomeTabPlainText
  style?: 'primary' | 'danger'
  value?: string
  url?: string
  confirm?: {
    title: HomeTabPlainText
    text: HomeTabPlainText
    confirm: HomeTabPlainText
    deny: HomeTabPlainText
  }
}
export type HomeTabBlock =
  | { type: 'header'; text: HomeTabPlainText }
  | { type: 'section'; text: HomeTabMrkdwnText; accessory?: HomeTabButton }
  | { type: 'context'; elements: HomeTabMrkdwnText[] }
  | { type: 'divider' }
  | {
      type: 'input'
      dispatch_action: true
      element: {
        type: 'plain_text_input'
        action_id: string
        placeholder: HomeTabPlainText
        max_length: number
        dispatch_action_config: { trigger_actions_on: ['on_enter_pressed'] }
      }
      label: HomeTabPlainText
    }

/** A status button: pressing it confirms then acts (`action` is set), or else opens `url`. `status` is its value, which the click handler reads; the id is per session. */
export function statusButton(shown: { status: string; label: string; tone?: 'primary' | 'danger'; action?: { title: string; text: string; confirm: string } }, sessionId: string, url: string): HomeTabButton {
  const { status, label, tone, action } = shown
  return {
    type: 'button',
    action_id: `${HOME_STATUS_ACTION_PREFIX}${sessionId}`,
    text: { type: 'plain_text', text: label, emoji: true },
    ...(tone ? { style: tone } : {}),
    ...(action
      ? {
          value: status,
          confirm: {
            title: { type: 'plain_text', text: action.title },
            text: { type: 'plain_text', text: action.text },
            confirm: { type: 'plain_text', text: action.confirm },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        }
      : url ? { url } : {}),
  }
}

/** Plain text as mrkdwn: Slack's three entities escaped, and the marks that would open bold, strike or code dropped. */
export const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[*~`]/g, '')
export const link = (url: string, text: string): string => url ? `<${url}|${esc(text)}>` : esc(text)
