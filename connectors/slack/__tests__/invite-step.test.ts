// The one step a not-in-channel refusal gives the operator. Slack's /invite reads a typed name only to its first space, so an app whose name
// has one is invited by its bot's handle, or, before the handle is known, picked from Slack's list.
import { describe, expect, test } from 'bun:test'
import { cantFetch, cantRead, inviteStep } from '../places.js'
import { hydra } from './slack-config.js'

const apps = { default: { displayName: 'Ops Desk Bot' }, sales: { displayName: 'sales' } }

describe('inviteStep', () => {
  test("the bot's handle when it is known, whatever the app's name", () => {
    expect(inviteStep(apps, 'default', 'opsdesk')).toBe('type `/invite @opsdesk` there')
  })
  test('a one-word name before the handle is known', () => {
    expect(inviteStep(apps, 'sales', undefined, 'in it')).toBe('type `/invite @sales` in it')
  })
  test('a name with a space, before the handle is known: picked from the list, never typed through', () => {
    expect(inviteStep(apps, 'default', undefined)).toBe("type `/invite @Ops Desk Bot` there, picking Ops Desk Bot from Slack's list as they type")
  })
})

describe('cantRead', () => {
  const withToken = hydra(`
operator = "op"
[slack.apps.default]
bot_token_env = "B"
socket_token_env = "A"
operator_token_env = "HYDRA_SLACK_USER_TOKEN"
display_name = "Ops Desk Bot"
[people.op]
addresses = ["slack:UOP"]
`).slackApps
  const thread = { channel: 'C9', threadTs: '1.000001' }
  const TRIED = 'An API error occurred: not_in_channel; as the operator: An API error occurred: not_in_channel'
  test("the operator's token was tried and can't read it either: a listening session's operator joins it, never an /invite", () => {
    expect(cantRead(withToken, 'default', '#ops-room', TRIED, { handle: 'opsdesk', thread }))
      .toBe('neither Ops Desk Bot nor the operator is in #ops-room. Ask the operator to join it (that alone lets hydra read it, as the operator); then bind again')
  })
  test("a specialist is told only to invite its bot: it answers as the bot, and a tag where the bot isn't never reaches hydra", () => {
    expect(cantRead(withToken, 'default', '#ops-room', TRIED, { handle: 'opsdesk', then: 'tag', thread }))
      .toBe("Ops Desk Bot isn't in #ops-room. Ask the operator to type `/invite @opsdesk` there; then a tag in the thread opens it again")
    expect(cantRead(withToken, 'default', '#ops-room', TRIED, { handle: 'opsdesk' })).toStartWith("Ops Desk Bot isn't in #ops-room. Ask the operator to type `/invite @opsdesk` there; then bind again")
  })
  test("the operator's token named but never tried (its variable is empty): not told to join; told to fill the variable", () => {
    expect(cantRead(withToken, 'default', '#ops-room', 'An API error occurred: not_in_channel', { handle: 'opsdesk', thread }))
      .toBe("Ops Desk Bot isn't in #ops-room. Ask the operator to type `/invite @opsdesk` there, or to put the operator's token in the variable the `operator_token_env` of Ops Desk Bot (`[slack.apps.default]`) names so it is read as the operator; then bind again")
  })
})

// An app that reads as the operator (`desk`) beside one that has only its bot (`default`): what a session that only listens is told.
describe("with an app that reads as the operator, a session is pointed at it, never asked for an /invite", () => {
  const two = hydra(`
operator = "op"
[slack.apps.default]
bot_token_env = "B"
socket_token_env = "A"
[slack.apps.desk]
bot_token_env = "DB"
socket_token_env = "DA"
operator_token_env = "HYDRA_SLACK_USER_TOKEN"
[people.op]
addresses = ["slack:UOP"]
`).slackApps
  const thread = { channel: 'C9', threadTs: '1.000001' }
  const NIC = 'An API error occurred: not_in_channel'
  test('the let-go alert to a listening session names the conversation to bind through it', () => {
    expect(cantRead(two, 'default', '#ops-room', NIC, { then: 'bind', thread, readers: ['desk'] })).toBe("hydra isn't in #ops-room, but desk reads as the operator: bind slack:desk:C9:1.000001 instead")
  })
  test("a specialist's conversation still needs its bot invited: it answers as the bot", () => {
    expect(cantRead(two, 'default', '#ops-room', NIC, { then: 'tag', thread, readers: ['desk'] })).toStartWith("hydra isn't in #ops-room. Ask the operator to type `/invite @hydra` there")
  })
  test('with no app that reads as the operator, the invite, or an operator token', () => {
    expect(cantRead({ default: two.default }, 'default', '#ops-room', NIC, { thread, readers: [] })).toBe("hydra isn't in #ops-room. Ask the operator to type `/invite @hydra` there, or to set the `operator_token_env` of hydra (`[slack.apps.default]`) so it is read as the operator; then bind again")
  })
  test('fetch_messages: bind it through that app first, then read it', () => {
    expect(cantFetch(two, 'default', '#ops-room', thread)).toBe("hydra isn't in #ops-room, and the operator's token reads only a conversation hydra holds. Bind it first (bind_conversation(conversation=\"slack:desk:C9:1.000001\")), through desk, which reads as the operator, then read slack:desk:C9:1.000001: its new messages are delivered to this session until it is idle a week")
  })
  test('with no such app, fetch_messages asks for the invite', () => {
    expect(cantFetch({ default: two.default }, 'default', '#ops-room', thread, 'hydra_bot')).toBe("hydra isn't in #ops-room. Ask the operator to type `/invite @hydra_bot` there")
  })
})
